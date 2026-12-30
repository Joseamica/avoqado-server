import { createHash } from 'crypto'
import prisma from '../../utils/prismaClient'
import {
  IvaTratamiento,
  Menu,
  MenuCategory,
  Prisma,
  ModifierGroup,
  Modifier,
  ProductGroupSource,
  ProductModifierGroup,
  ProductType,
  Unit,
} from '@prisma/client'
import { CreateMenuCategoryDto, UpdateMenuCategoryDto, ReorderMenuCategoriesDto } from '../../schemas/dashboard/menuCategory.schema'
import {
  CreateMenuDto,
  UpdateMenuDto,
  CloneMenuDto,
  ReorderMenusDto,
  ReorderProductsDto,
  AssignCategoryToMenuDto,
  CreateModifierGroupDto,
  UpdateModifierGroupDto,
  CreateModifierDto,
  UpdateModifierDto,
  AssignModifierGroupToProductDto,
} from '../../schemas/dashboard/menu.schema'
import AppError, { NotFoundError, BadRequestError, ConflictError } from '../../errors/AppError'
import { fitsRecipeCostColumnV1 } from './recipe-cost-calculator'
import { crearYMarcar } from '@/utils/quedaHecho'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { generateSlug } from '../../utils/slugify'
import { areUnitsCompatible, quantityInUnit } from '../../utils/unitConversion'
import { MENSAJE_PADRE_FUERA_DEL_NEGOCIO, padreEsDelNegocio } from '../menus/padreDeCategoria'
import { toMinutes } from '../mobile/menu.mobile.service'
import { ONLINE_PRODUCT_WHERE } from '../online-ordering/menu.service'
import { TX_DEL_AREA, areaBajoCandado, areasGuardadas, claveDeNombre } from '../menus/areaDeReportes'
import { PresupuestoDeEspera } from '../../utils/esperaDeCandados'
import { exigirGrupoVendible, motivoDeMinimoInalcanzable, revisarMinimoBajoCandado, type ReglaDelGrupo } from '../menus/minimoDelGrupo'
import { deleteFileFromStorage, estaEnLaCarpetaDelNegocio } from '../storage.service'
import logger from '../../config/logger'
import socketManager from '../../communication/sockets'
import { logAction } from './activity-log.service'
import { archivarProductos } from './product.dashboard.service'
import { productGroupInclude, withVariantFields } from '../product-variants/variantPayload'
import { assertLooseProductForModifiers, assertNoGroupedProducts } from '../product-variants/groupOwnedFields'
import { groupOwnedFieldError, isGroupWriterViolation } from '../product-variants/variantErrors'
import { MAX_OPTIONS, MAX_VARIANTS_PER_GROUP, assertAllowedGroupType } from '../product-variants/variantNaming'
import {
  assertNoMasterCatalog,
  createVariantRows,
  lockGroup,
  type GroupContext,
  type VariantRowInput,
} from '../product-variants/productGroup.service'
import {
  checkVariantRowsAgainstDb,
  createGroupTx,
  ensureOptionValuesTx,
  familyIdentityConflict,
  groupContextOf,
  loadGroupContextTx,
  loadGroupForWrite,
  lockGroupForCleanup,
  manualGroupByName,
  optionValuesCapacity,
} from '../product-variants/groupWriterTx'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { nombreDelPlanParaTexto } from '@/mcp/planGate'
import { getUnitAbbreviation } from '../labels/labelPdfRenderer'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { bloquearParaCambiarIva } from '../fiscal/exclusionContable'
import { ETIQUETA_DE_IVA, TRATAMIENTOS_OFRECIDOS_V1 } from '../fiscal/ivaTratamiento'
import {
  ensureQuantityInventoryRow,
  inventoryMethodForNewProduct,
  isNonInventoriable,
  NON_INVENTORIABLE_MESSAGE,
} from './quantityInventoryRow'
import type { CatalogActor } from '../../types/master-catalog'
import { formasGuardadas, limpiarMarca, marcasDeLaImportacion } from '../menus/marcaDelProducto'
import { puedeCambiarDeTipo } from '../reservation/tipoFijo'
import {
  assertLegacyCatalogGovernanceComputedForVenue,
  assertLegacyCatalogGovernanceForVenue,
  writeLegacyServiceProductCreationAuditForVenue,
} from '../master-catalog/catalogGovernance.service'
import { getContext } from '@/observability/executionContext'

// Sin tipo de retorno explícito: lo lee la TPV (`/tpv/venues/:venueId/menus`) y cada producto lleva los 4 campos de variantes.
export async function getMenus(venueId: string) {
  const menus = await prisma.menu.findMany({
    where: { venueId },
    include: {
      categories: {
        where: { category: { deletedAt: null } }, // una eliminada no sale en el menú (encargo bc1dcc)
        orderBy: {
          displayOrder: 'asc',
        },
        include: {
          category: {
            include: {
              products: { where: { deletedAt: null }, include: productGroupInclude },
            },
          },
        },
      },
    },
    orderBy: {
      displayOrder: 'asc',
    },
  })
  // Variantes: productGroupId/Name/ImageUrl + variantOptions (nunca un campo «variants»).
  return menus.map(menu => ({
    ...menu,
    categories: menu.categories.map(asignacion => ({
      ...asignacion,
      category: { ...asignacion.category, products: asignacion.category.products.map(withVariantFields) },
    })),
  }))
}

/** Lo agruparon entre el pre-chequeo y la escritura: el trigger del escritor único lo frena; 409 en español, nunca 500. */
function rechazoDelEscritorUnico(e: unknown): never {
  if (isGroupWriterViolation(e)) throw groupOwnedFieldError('con variantes')
  throw e
}

export const MENSAJE_MENU_FUERA_DEL_NEGOCIO = 'No encontramos alguno de los menús en este negocio. Vuelve a elegirlos.'

/**
 * Los menús a los que se asigna una categoría tienen que ser de ESTE negocio (hz:5fad4f26:D1, auditoría): antes se escribían
 * sólo por id, y una categoría podía quedar colgada del menú de otro negocio. El aviso es el mismo exista o no el menú en otro
 * lado: no se confirma que un id ajeno existe. Se revisa ANTES de escribir nada.
 */
async function exigirMenusDelNegocio(venueId: string, menus: ReadonlyArray<{ value: string }> | undefined): Promise<string[]> {
  const menuIds = [...new Set((menus ?? []).map(m => m.value))]
  if (menuIds.length === 0) return menuIds
  const propios = await prisma.menu.count({ where: { id: { in: menuIds }, venueId } })
  if (propios !== menuIds.length) throw new BadRequestError(MENSAJE_MENU_FUERA_DEL_NEGOCIO)
  return menuIds
}

export async function createMenuCategory(venueId: string, data: CreateMenuCategoryDto): Promise<MenuCategory> {
  // Variantes (A9): mover una talla a otra categoría se hace desde su padre; se rechaza ANTES de crear la categoría.
  await assertNoGroupedProducts(
    prisma,
    venueId,
    (data.avoqadoProducts ?? []).map((p: { value: string }) => p.value),
    'la categoría',
  )
  const menuIds = await exigirMenusDelNegocio(venueId, data.avoqadoMenus)
  const slug = generateSlug(data.name)

  const existingCategory = await prisma.menuCategory.findUnique({
    where: { venueId_slug: { venueId, slug } },
  })

  if ((existingCategory && !existingCategory.deletedAt) || (await hayVisibleConEseNombre(venueId, data.name))) {
    throw new BadRequestError(`Ya existe una categoría con el nombre '${data.name}' en esta sucursal.`)
  }
  // El nombre de una ELIMINADA (encargo bc1dcc) sí se puede usar: el dueño ya no la ve. Se REUSA esa misma fila, como cuando hoy
  // se vuelve a prender una apagada. Así nunca hay dos «EVENTO»: sus productos borrados, si regresan, caen en la que el dueño ve,
  // y una promoción por nombre no alcanza a otra categoría (Codex r5). Sus reglas (comisiones, promociones) siguen, como al prenderla.
  // Sólo con el MISMO nombre (sin mayúsculas ni espacios): «21» no reusa a «2+1» aunque compartan slug; eso se rechaza como hoy.
  const mismoNombreQue = (c: { name: string }) => c.name.trim().toLowerCase() === data.name.trim().toLowerCase()
  if (existingCategory?.deletedAt && !mismoNombreQue(existingCategory)) {
    throw new BadRequestError(`Ya existe una categoría con el nombre '${data.name}' en esta sucursal.`)
  }
  const reusar = existingCategory?.deletedAt ? existingCategory : await eliminadaConEseNombre(venueId, data.name)

  const createData: Prisma.MenuCategoryCreateInput = {
    // Explicitly map fields from DTO to ensure type safety and avoid passing unwanted properties
    name: data.name.trim(),
    description: data.description,
    displayOrder: data.displayOrder,
    imageUrl: data.imageUrl,
    color: data.color,
    icon: data.icon,
    active: data.active,
    availableFrom: data.availableFrom,
    availableUntil: data.availableUntil,
    // availableDays: data.availableDays, // Handled below
    slug, // generated slug
    venue: { connect: { id: venueId } },
    // Campos fiscales SAT (CFDI 4.0) — defaults para productos de la categoría
    ...(data.defaultSatProductKey !== undefined && { defaultSatProductKey: data.defaultSatProductKey }),
    ...(data.defaultSatUnitKey !== undefined && { defaultSatUnitKey: data.defaultSatUnitKey }),
  }

  if (data.parentId) {
    // na7522fd: el padre tiene que ser de ESTE negocio (antes se conectaba sólo por id).
    if (!(await padreEsDelNegocio(venueId, data.parentId))) throw new BadRequestError(MENSAJE_PADRE_FUERA_DEL_NEGOCIO)
    createData.parent = { connect: { id: data.parentId } }
  }
  // If data.parentId is null or undefined, it's omitted, Prisma won't try to set it to null.

  // Estación de impresión (ruteo de comandas) — relation field, not a raw scalar
  // (MenuCategoryCreateInput is the "checked" Prisma input, so the FK must be set
  // via the relation object, same as `parent` above).
  if (data.printStationId) {
    createData.printStation = { connect: { id: data.printStationId } }
  }

  // Handle availableDays specifically for null case
  if (data.availableDays === null) {
    createData.availableDays = undefined // Treat null as 'not set' for create
  } else if (data.availableDays) {
    // If availableDays is an array of objects with value property (from MultiSelector)
    if (
      Array.isArray(data.availableDays) &&
      data.availableDays.length > 0 &&
      typeof data.availableDays[0] === 'object' &&
      'value' in data.availableDays[0]
    ) {
      createData.availableDays = data.availableDays.map((day: any) => day.value)
    } else {
      createData.availableDays = data.availableDays
    }
  }

  // Reusar = prenderla y editarla con lo que el alta trae CON valor, en UNA transacción con sus menús y productos (Codex r6-r9): el
  // formulario manda vacío lo que el dueño no tocó, y eso no borra la clave SAT, el horario ni la impresora que tenía; si algo
  // falla (un menú que se borró en medio), no queda nada a medias. El horario sólo se aplica completo (de y hasta juntos), como
  // lo exige la edición. El nombre se queda tal cual (sólo cambian mayúsculas o espacios: las promociones lo leen tal cual).
  const conValor = (v: unknown) => v !== undefined && v !== null && v !== ''
  const dias = Array.isArray(createData.availableDays) ? (createData.availableDays as string[]) : []
  const horarioCompleto = conValor(createData.availableFrom) && conValor(createData.availableUntil)
  const menuAssignments = menuIds.map(menuId => ({ menuId }))
  const productIds = (data.avoqadoProducts ?? []).map(product => product.value)
  // Menús y productos de la categoría (alta nueva, o dentro de la transacción del reuso).
  const asignar = async (db: Prisma.TransactionClient, categoryId: string) => {
    if (menuAssignments.length > 0) {
      await db.menuCategoryAssignment.createMany({ data: menuAssignments.map(m => ({ ...m, categoryId })) })
    }
    if (productIds.length > 0) {
      await db.product.updateMany({ where: { id: { in: productIds }, venueId }, data: { categoryId } }).catch(rechazoDelEscritorUnico)
    }
  }

  // Cambiar la clave SAT de una categoría que ya existió es EDITARLA (permiso `menu:update`, y cambia lo que heredan sus ventas
  // por facturar): el alta no lo hace a escondidas (Codex r10). Si trae otra clave, se dice y no se toca nada.
  if (
    reusar &&
    ((conValor(createData.defaultSatProductKey) && createData.defaultSatProductKey !== reusar.defaultSatProductKey) ||
      (conValor(createData.defaultSatUnitKey) && createData.defaultSatUnitKey !== reusar.defaultSatUnitKey))
  ) {
    throw new BadRequestError(
      `Ya tuviste una categoría «${reusar.name}» con otra clave SAT. Créala sin clave SAT y después cámbiala en Editar categoría.`,
      'CATEGORY_REUSE_SAT_CHANGE',
    )
  }
  // Área para reportes (hz:5fad4f26:D1): el panel no la pide en el alta; llega por la API o el MCP, y sólo cuenta si viene en el
  // cuerpo (`null` o vacío la QUITAN, también a una categoría restaurada, que sin mandarla conserva la que tenía). Se resuelve bajo
  // el candado del negocio y se escribe en la MISMA transacción que la categoría: si algo falla, no queda nada a medias.
  const conArea = data.reportArea !== undefined
  const category = reusar
    ? await prisma
        .$transaction(
          async tx => {
            const reportArea = conArea
              ? await areaBajoCandado(tx, PresupuestoDeEspera.para(TX_DEL_AREA.timeout), venueId, data.reportArea, reusar.id)
              : undefined
            const reusada = await tx.menuCategory.update({
              where: { id: reusar.id, venueId, deletedAt: { not: null } },
              data: {
                ...(conArea && { reportArea }),
                ...(conValor(createData.description) && { description: createData.description }),
                ...(conValor(createData.imageUrl) && { imageUrl: createData.imageUrl }),
                ...(conValor(createData.color) && { color: createData.color }),
                ...(conValor(createData.icon) && { icon: createData.icon }),
                ...(conValor(createData.displayOrder) && { displayOrder: createData.displayOrder }),
                active: createData.active ?? true,
                deletedAt: null,
                isDemo: false,
                ...(horarioCompleto && { availableFrom: createData.availableFrom, availableUntil: createData.availableUntil }),
                ...(dias.length > 0 && { availableDays: { set: dias } }),
                ...(createData.parent ? { parent: createData.parent } : {}),
                ...(createData.printStation ? { printStation: createData.printStation } : {}),
              },
            })
            // Sus menús son los que eligió el alta, como al editarla (una asignación que se coló tras el «Eliminar» no estorba).
            await tx.menuCategoryAssignment.deleteMany({ where: { categoryId: reusada.id } })
            await asignar(tx, reusada.id)
            return reusada
          },
          conArea ? TX_DEL_AREA : undefined,
        )
        .catch(e => {
          // Una importación o un producto que regresó la volvió a mostrar en medio: ya existe, como cualquier otra con ese nombre.
          if ((e as any)?.code === 'P2025') {
            throw new BadRequestError(`Ya existe una categoría con el nombre '${data.name}' en esta sucursal.`)
          }
          throw e
        })
    : conArea
      ? // Alta con área: la categoría, sus menús y productos y su área, en una transacción.
        await prisma.$transaction(async tx => {
          const reportArea = await areaBajoCandado(tx, PresupuestoDeEspera.para(TX_DEL_AREA.timeout), venueId, data.reportArea)
          const creada = await tx.menuCategory.create({ data: { ...createData, reportArea } })
          await asignar(tx, creada.id)
          return creada
        }, TX_DEL_AREA)
      : await prisma.menuCategory.create({ data: createData })

  // El alta de siempre (sin área) sigue igual: crea y después asigna, como hasta hoy.
  if (!reusar && !conArea) await asignar(prisma, category.id)

  // 🔌 REAL-TIME: Broadcast category creation via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    const affectedItemCount = data.avoqadoProducts?.length || 0

    broadcastingService.broadcastMenuCategoryUpdated(venueId, {
      categoryId: category.id,
      categoryName: category.name,
      action: 'CREATED',
      displayOrder: category.displayOrder,
      active: category.active,
      parentId: category.parentId,
      affectedItemCount,
    })

    logger.info('🔌 Menu category created event broadcasted', {
      venueId,
      categoryId: category.id,
      categoryName: category.name,
      affectedItemCount,
    })
  }

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MENU_CATEGORY_CREATED',
    entity: 'MenuCategory',
    entityId: category.id,
    data: { name: category.name },
  })

  return category
}

/** Una categoría ELIMINADA con este nombre (sin importar mayúsculas), para reusarla al crear otra igual. */
async function eliminadaConEseNombre(venueId: string, name: string): Promise<MenuCategory | null> {
  return prisma.menuCategory.findFirst({
    where: { venueId, deletedAt: { not: null }, name: { equals: name.trim(), mode: 'insensitive' } },
    orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
  })
}

/** ¿El dueño ya ve otra categoría con este nombre? (sin importar mayúsculas; `excepto` = la que se está editando) */
async function hayVisibleConEseNombre(venueId: string, name: string, excepto?: string): Promise<boolean> {
  const otra = await prisma.menuCategory.findFirst({
    where: {
      venueId,
      deletedAt: null,
      name: { equals: name.trim(), mode: 'insensitive' },
      ...(excepto ? { id: { not: excepto } } : {}),
    },
    select: { id: true },
  })
  return otra != null
}

/**
 * La ficha de una categoría. `reportAreas` (hz:5fad4f26:D1) = las áreas de reportes que ya tiene el negocio, para el selector de
 * la ficha: las MISMAS que reconoce el guardado, también las que sólo viven en una categoría eliminada (siguen en el reporte). Si
 * esa lectura falla la ficha se entrega igual, sin el campo.
 */
export async function getMenuCategoryById(venueId: string, categoryId: string): Promise<MenuCategory & { reportAreas?: string[] }> {
  const category = await prisma.menuCategory.findUnique({
    where: { id: categoryId, venueId, deletedAt: null }, // una eliminada ya no existe para el dueño
    include: {
      products: { where: { deletedAt: null } },
      menus: {
        include: {
          menu: true,
        },
      },
    }, // Include children and products as needed
  })

  if (!category) {
    throw new NotFoundError(`Menu category with ID ${categoryId} not found in venue ${venueId}.`)
  }
  const reportAreas = await areasGuardadas(prisma, venueId).catch(error => {
    logger.warn('Área de reportes: no se pudieron leer las áreas del negocio para la ficha', { venueId, categoryId, error })
    return undefined
  })
  return reportAreas ? { ...category, reportAreas } : category
}

export async function listMenuCategoriesForVenue(venueId: string): Promise<MenuCategory[]> {
  return prisma.menuCategory.findMany({
    // Fetch top-level categories. Las eliminadas no se enseñan; una hija visible de un padre eliminado sale arriba (encargo bc1dcc).
    where: { venueId, deletedAt: null, OR: [{ parentId: null }, { parent: { deletedAt: { not: null } } }] },
    orderBy: { displayOrder: 'asc' },
    include: {
      menus: true,
      children: {
        // Recursively fetch children
        where: { deletedAt: null },
        orderBy: { displayOrder: 'asc' },
        include: { children: { where: { deletedAt: null } } },
      },
      products: { where: { deletedAt: null }, orderBy: { displayOrder: 'asc' } },
    },
  })
}

/** A dónde pasan los productos que el dueño quita de una categoría (hz:5fad4f26:D11). El panel compara con este mismo texto. */
export const SIN_CATEGORIA = 'Sin categoría'

/**
 * La «Sin categoría» del negocio, dentro de la transacción del guardado. Se reusa la que ya ve el dueño (el mismo nombre sin
 * mayúsculas ni acentos: «Sin categoria» es ésta; si hay dos, la que está a la venta); una que eliminó se vuelve a mostrar,
 * prendida, como al crearla a mano; si no hay, se crea sin menú (los menús los pone quien la usa).
 */
export async function sinCategoriaDelNegocio(tx: Prisma.TransactionClient, venueId: string) {
  const datos = { id: true, name: true, displayOrder: true, active: true, parentId: true } as const
  const conEseNombre = async (
    deletedAt: Prisma.MenuCategoryWhereInput['deletedAt'],
    orderBy: Prisma.MenuCategoryOrderByWithRelationInput[],
  ) => {
    // La base no quita acentos: se le piden las que empiezan igual y aquí se comparan con la regla de siempre.
    const parecidas = await tx.menuCategory.findMany({
      where: { venueId, name: { contains: 'sin categor', mode: 'insensitive' }, deletedAt },
      orderBy,
      take: 20,
      select: datos,
    })
    return parecidas.find(c => claveDeNombre(c.name) === claveDeNombre(SIN_CATEGORIA))
  }
  const visible = () => conEseNombre(null, [{ active: 'desc' }, { id: 'asc' }])

  const ya = await visible()
  if (ya) return { ...ya, creada: false }
  // Dos guardados a la vez (en dos categorías) crearían dos.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`sin-categoria:${venueId}`}))::text`
  const trasEsperar = await visible()
  if (trasEsperar) return { ...trasEsperar, creada: false }

  const eliminada = await conEseNombre({ not: null }, [{ deletedAt: 'desc' }, { id: 'asc' }])
  if (eliminada) {
    const otraVez = await tx.menuCategory.update({ where: { id: eliminada.id }, data: { active: true, deletedAt: null }, select: datos })
    return { ...otraVez, creada: true }
  }
  // ponytail: si otra categoría ya usa el slug (otro nombre que da el mismo), lleva sufijo. Una «Sin categoría» creada a mano en
  // el mismo instante no toma este candado y haría fallar el guardado (se reintenta y la reusa).
  const slug = generateSlug(SIN_CATEGORIA)
  const ocupado = await tx.menuCategory.findUnique({ where: { venueId_slug: { venueId, slug } }, select: { id: true } })
  // Al final: con el orden 0 de fábrica saldría en la caja antes que las que el dueño ordenó (como los grupos, hz:960ee149:D1).
  const ultima = await tx.menuCategory.findFirst({
    where: { venueId, deletedAt: null },
    orderBy: { displayOrder: 'desc' },
    select: { displayOrder: true },
  })
  const nueva = await tx.menuCategory.create({
    data: {
      venueId,
      name: SIN_CATEGORIA,
      slug: ocupado ? `${slug}-${Date.now().toString(36)}` : slug,
      displayOrder: ultima ? Math.min(ultima.displayOrder + 1, 2_147_483_647) : 0,
    },
    select: datos,
  })
  return { ...nueva, creada: true }
}

type HorarioDeMenu = Pick<Menu, 'startDate' | 'endDate' | 'availableDays' | 'availableFrom' | 'availableUntil'>

/** El horario de un menú como lo lee la tienda (`appliesNow`): '' = a toda hora, que en el panel son los 7 días y sin horas. */
function horarioEnLaTienda(m: HorarioDeMenu): string {
  const dias = new Set(m.availableDays)
  const [desde, hasta] = [toMinutes(m.availableFrom), toMinutes(m.availableUntil)]
  return [
    m.startDate && `desde ${m.startDate.toISOString()}`,
    m.endDate && `hasta ${m.endDate.toISOString()}`,
    dias.size % 7 !== 0 && [...dias].sort().join(),
    desde !== null && hasta !== null && `${desde}-${hasta}`,
  ]
    .filter(Boolean)
    .join(' ')
}

/**
 * Quitar productos de una categoría (hz:5fad4f26:D11, founder 2-dic): como en Square y Toast no se borran ni se esconden, pasan a
 * «Sin categoría» y se siguen vendiendo (`Product.categoryId` es obligatorio). Sólo los de la lista que SIGUEN vivos en esta
 * categoría: una ficha abierta desde antes no toca lo que otro movió. Para que la caja la vea donde veía la de origen, «Sin
 * categoría» se suma a los menús de la de origen y de sus padres: Mesas y «Menú del aparato» muestran las categorías de cada menú
 * (y Mesas, las hijas de ésas); la TPV, todas las activas. Lo que «Sin categoría» YA tenía no cambia por esto: ni se prende lo que
 * el dueño pausó, ni se le mueve el horario de la tienda en línea. Va en la transacción del guardado. `null` = no se movió nada.
 */
async function moverASinCategoria(tx: Prisma.TransactionClient, venueId: string, categoryId: string, ids: string[]) {
  const productos = await tx.product.findMany({
    where: { id: { in: ids }, venueId, categoryId, deletedAt: null },
    select: { id: true, name: true },
    orderBy: { id: 'asc' },
    take: ids.length,
  })
  if (productos.length === 0) return null
  const destino = await sinCategoriaDelNegocio(tx, venueId)
  if (destino.id === categoryId) return null // la ficha de la propia «Sin categoría»: no hay a dónde mandarlos

  // Pausada, lo que llega dejaría de venderse en línea. Vacía, se prende; con productos no: volvería a vender lo que el dueño pausó.
  const prendida = !destino.active
  if (prendida) {
    if ((await tx.product.count({ where: { venueId, categoryId: destino.id, deletedAt: null } })) > 0)
      throw new ConflictError(
        `Los productos que quitas pasan a «${destino.name}», y está pausada. Actívala y vuelve a guardar, o agrégalos a otra categoría.`,
      )
    await tx.menuCategory.update({ where: { id: destino.id }, data: { active: true } })
    destino.active = true
  }

  // Los menús de la de origen y los que «Sin categoría» ya tiene. `orden`: el lugar que sigue en cada uno, para que quede al final
  // y no antes de las que el dueño ordenó. `enLinea` y el horario: lo que mira la tienda en línea (`loadCategoryVisibility`).
  const menus = await tx.$queryRaw<Array<HorarioDeMenu & { menuId: string; orden: number; yaEsta: boolean; enLinea: boolean }>>`
    WITH RECURSIVE cadena(id, "parentId", nivel) AS (
      SELECT id, "parentId", 1 FROM "MenuCategory" WHERE id = ${categoryId} AND "venueId" = ${venueId}
      UNION ALL
      SELECT c.id, c."parentId", cadena.nivel + 1 FROM "MenuCategory" c JOIN cadena ON c.id = cadena."parentId"
       WHERE c."venueId" = ${venueId} AND cadena.nivel < 50
    )
    SELECT m.id AS "menuId",
           LEAST(MAX(todas."displayOrder")::bigint + 1, 2147483647)::int AS orden,
           bool_or(todas."categoryId" = ${destino.id}) AS "yaEsta",
           m.active AND m."appliesToOnline" AS "enLinea",
           m."startDate", m."endDate", m."availableDays", m."availableFrom", m."availableUntil"
      FROM "Menu" m JOIN "MenuCategoryAssignment" todas ON todas."menuId" = m.id
     WHERE m."venueId" = ${venueId}
     GROUP BY m.id
    HAVING bool_or(todas."categoryId" = ${destino.id} OR todas."categoryId" IN (SELECT id FROM cadena))`
  let nuevos = menus.filter(m => !m.yaEsta)
  // La tienda vende una categoría en las horas de sus menús en línea, o a toda hora si no está en ninguno. A un menú con otro horario
  // no se suma si «Sin categoría» ya vende algo en línea (lo pausado cuenta: puede volver). ponytail: ni aunque quepa en el suyo.
  const enLinea = menus.filter(m => m.enLinea)
  const suyas = new Set(enLinea.filter(m => m.yaEsta).map(horarioEnLaTienda))
  const aTodaHora = suyas.size > 0 ? suyas.has('') : enLinea.some(m => horarioEnLaTienda(m) === '')
  const leCambiaLasHoras = (m: (typeof menus)[number]) => m.enLinea && !aTodaHora && !suyas.has(horarioEnLaTienda(m))
  if (
    nuevos.some(leCambiaLasHoras) &&
    (await tx.product.count({ where: { venueId, categoryId: destino.id, ...ONLINE_PRODUCT_WHERE, active: undefined } })) > 0
  )
    nuevos = nuevos.filter(m => !leCambiaLasHoras(m))
  if (nuevos.length > 0) {
    await tx.menuCategoryAssignment.createMany({
      data: nuevos.map(({ menuId, orden }) => ({ menuId, categoryId: destino.id, displayOrder: orden })),
      skipDuplicates: true,
    })
  }
  await tx.product
    .updateMany({ where: { id: { in: productos.map(p => p.id) }, venueId, categoryId }, data: { categoryId: destino.id } })
    .catch(rechazoDelEscritorUnico)
  return { destino: { ...destino, prendida }, productos }
}

export async function updateMenuCategory(venueId: string, categoryId: string, data: UpdateMenuCategoryDto): Promise<MenuCategory> {
  // Productos quitados con la ✕ (hz:5fad4f26:D11). Uno que también viene entre los elegidos se queda.
  const elegidos = new Set((data.avoqadoProducts ?? []).map(p => p.value))
  const quitados = [...new Set(data.removedProductIds ?? [])].filter(id => !elegidos.has(id))
  // Variantes (A9): igual que al crear — antes de tocar nada. Sólo cuentan los que CAMBIARÍAN de categoría (Codex #7): de los
  // elegidos, los que no están aquí; de los quitados, los que sí.
  await assertNoGroupedProducts(
    prisma,
    venueId,
    (data.avoqadoProducts ?? []).map((p: { value: string }) => p.value),
    'la categoría',
    { categoryId },
  )
  await assertNoGroupedProducts(prisma, venueId, quitados, 'la categoría', { categoryId: { not: categoryId } })
  const category = await prisma.menuCategory.findUnique({
    where: { id: categoryId, venueId, deletedAt: null }, // una eliminada no se edita (ni se vuelve a prender por aquí)
  })

  if (!category) {
    throw new NotFoundError(`Menu category with ID ${categoryId} not found in venue ${venueId}.`)
  }
  const menuIds = await exigirMenusDelNegocio(venueId, data.avoqadoMenus)

  const updateData: Prisma.MenuCategoryUpdateInput = {}

  if (data.name && data.name !== category.name) {
    updateData.name = data.name
    const newSlugFromName = generateSlug(data.name) // Ensure slug is a string for the check
    updateData.slug = newSlugFromName
    const existingCategoryWithNewSlug = await prisma.menuCategory.findUnique({
      where: { venueId_slug: { venueId, slug: newSlugFromName } }, // Use the string variable here
    })
    if (existingCategoryWithNewSlug && existingCategoryWithNewSlug.id !== categoryId) {
      throw new BadRequestError(`Ya existe una categoría con el nombre '${data.name}' en esta sucursal.`) // mismo aviso que el alta (hz:5fad4f26:D2)
    }
  } else if (data.name) {
    updateData.name = data.name // Name provided but same as before, no slug change needed
  }

  // Assign other updatable fields from DTO if they exist
  if (data.description !== undefined) updateData.description = data.description
  if (data.displayOrder !== undefined) updateData.displayOrder = data.displayOrder
  if (data.imageUrl !== undefined) updateData.imageUrl = data.imageUrl
  if (data.color !== undefined) updateData.color = data.color
  if (data.icon !== undefined) updateData.icon = data.icon
  if (data.active !== undefined) updateData.active = data.active

  // Handle time fields with explicit null/undefined handling
  if ('availableFrom' in data) {
    updateData.availableFrom = data.availableFrom || null
  }
  if ('availableUntil' in data) {
    updateData.availableUntil = data.availableUntil || null
  }

  // Handle availableDays specifically for null and array cases in update
  if ('availableDays' in data) {
    if (data.availableDays === null) {
      updateData.availableDays = { set: [] } // Explicitly set to empty array if DTO provides null
    } else if (Array.isArray(data.availableDays)) {
      // If availableDays is an array of objects with value property (from MultiSelector)
      if (data.availableDays.length > 0 && typeof data.availableDays[0] === 'object' && 'value' in data.availableDays[0]) {
        updateData.availableDays = (data.availableDays as any[]).map((day: any) => day.value)
      } else {
        updateData.availableDays = data.availableDays // This implies { set: data.availableDays }
      }
    }
    // If data.availableDays is undefined (but key was present), Prisma treats it as no-op for this field.
  }

  // Campos fiscales SAT (CFDI 4.0) — defaults para productos de la categoría
  if ('defaultSatProductKey' in data) updateData.defaultSatProductKey = data.defaultSatProductKey ?? null
  if ('defaultSatUnitKey' in data) updateData.defaultSatUnitKey = data.defaultSatUnitKey ?? null

  // Estación de impresión (ruteo de comandas) — relation field, not a raw scalar
  // (MenuCategoryUpdateInput is the "checked" Prisma input, so the FK must be set
  // via the relation object, same as `parent` below).
  if ('printStationId' in data) {
    if (data.printStationId === null) {
      updateData.printStation = { disconnect: true }
    } else if (typeof data.printStationId === 'string') {
      updateData.printStation = { connect: { id: data.printStationId } }
    }
  }

  // Handle parentId explicitly
  if ('parentId' in data) {
    // parentId was present in the input DTO
    if (data.parentId === null) {
      // Client wants to remove parent
      updateData.parent = { disconnect: true }
    } else if (typeof data.parentId === 'string') {
      // Client wants to set/change parent — na7522fd: sólo a una categoría de ESTE negocio.
      if (!(await padreEsDelNegocio(venueId, data.parentId))) throw new BadRequestError(MENSAJE_PADRE_FUERA_DEL_NEGOCIO)
      updateData.parent = { connect: { id: data.parentId } }
    }
    // If data.parentId is undefined (but key was present), it implies no change to parent if not handled
    // Prisma treats undefined as 'do not update'.
  }

  // Lo que pasó a «Sin categoría» en este guardado (para la bitácora y el aviso a los aparatos).
  let movidos = null as Awaited<ReturnType<typeof moverASinCategoria>>

  // Las escrituras de la edición, sobre `db`: el cliente de siempre o, si el guardado trae área o quitados, una transacción.
  const escribir = async (db: Prisma.TransactionClient) => {
    // Menús de la categoría: por DIFERENCIA (hz:5fad4f26:D1, auditoría). Antes se borraban TODAS sus asignaciones y se recreaban
    // con orden 0, así que cualquier guardado de la ficha (renombrarla, ponerle área) la movía dentro de sus menús. Ahora sólo se
    // quitan las de menús que ya no vienen y sólo se crean las nuevas: las que siguen conservan su lugar.
    if (data.avoqadoMenus) {
      await db.menuCategoryAssignment.deleteMany({ where: { categoryId, menuId: { notIn: menuIds } } })
      if (menuIds.length > 0) {
        await db.menuCategoryAssignment.createMany({ data: menuIds.map(menuId => ({ menuId, categoryId })), skipDuplicates: true })
      }
    }

    // Productos elegidos: pasan a esta categoría.
    if (data.avoqadoProducts && data.avoqadoProducts.length > 0) {
      const productIds = data.avoqadoProducts.map(product => product.value)
      await db.product.updateMany({ where: { id: { in: productIds }, venueId }, data: { categoryId } }).catch(rechazoDelEscritorUnico)
    }

    // Productos quitados: pasan a «Sin categoría» (siempre dentro de una transacción, ver abajo).
    if (quitados.length > 0) movidos = await moverASinCategoria(db, venueId, categoryId, quitados)

    // `deletedAt: null` también en la ESCRITURA (Codex r1 #12): si la eliminaron entre la lectura y aquí, 404 y no se prende. Si
    // este mismo guardado movió un producto vivo a ella, la base ya la volvió a mostrar: es lo que el dueño pidió.
    return db.menuCategory.update({ where: { id: categoryId, venueId, deletedAt: null }, data: updateData }).catch(e => {
      if ((e as any)?.code === 'P2025') throw new NotFoundError(`Menu category with ID ${categoryId} not found in venue ${venueId}.`)
      throw e
    })
  }

  // Área para reportes (hz:5fad4f26:D1): sólo si viene en el cuerpo (vacía o null la quita; un guardado que no la manda no la
  // toca y escribe como siempre). Con texto se reusa la equivalente que el negocio ya tenga («panaderia» guarda «Panadería»). Se
  // resuelve bajo el candado del negocio y va en la MISMA transacción que el resto del guardado (menús, productos y la ficha): si
  // algo falla (la espera del candado, un dato que la base rechaza) no queda el nombre cambiado ni el menú movido.
  // Con productos quitados (hz:5fad4f26:D11), igual: «Sin categoría», sus menús y los productos movidos van con el resto.
  const conArea = data.reportArea !== undefined
  const updatedCategory =
    conArea || quitados.length > 0
      ? await prisma.$transaction(
          async tx => {
            if (conArea) {
              updateData.reportArea = await areaBajoCandado(
                tx,
                PresupuestoDeEspera.para(TX_DEL_AREA.timeout),
                venueId,
                data.reportArea,
                categoryId,
              )
            }
            return escribir(tx)
          },
          conArea ? TX_DEL_AREA : undefined,
        )
      : await escribir(prisma)

  // 🔌 REAL-TIME: Broadcast category update via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    // Count products in this category
    const productCount = await prisma.product.count({
      where: { categoryId, deletedAt: null },
    })

    // Determine action based on what changed
    const action = data.active !== undefined && data.active !== category.active ? (data.active ? 'ENABLED' : 'DISABLED') : 'UPDATED'

    broadcastingService.broadcastMenuCategoryUpdated(venueId, {
      categoryId: updatedCategory.id,
      categoryName: updatedCategory.name,
      action,
      displayOrder: updatedCategory.displayOrder,
      active: updatedCategory.active,
      parentId: updatedCategory.parentId,
      affectedItemCount: productCount,
    })

    logger.info('🔌 Menu category updated event broadcasted', {
      venueId,
      categoryId: updatedCategory.id,
      categoryName: updatedCategory.name,
      action,
      affectedItemCount: productCount,
    })

    // Los quitados llegaron a «Sin categoría»: también se avisa de ella, como de una categoría a la que se agregan productos.
    if (movidos) {
      const { destino } = movidos
      broadcastingService.broadcastMenuCategoryUpdated(venueId, {
        categoryId: destino.id,
        categoryName: destino.name,
        action: destino.creada ? 'CREATED' : destino.prendida ? 'ENABLED' : 'UPDATED',
        displayOrder: destino.displayOrder,
        active: destino.active,
        parentId: destino.parentId,
        affectedItemCount: await prisma.product.count({ where: { categoryId: destino.id, deletedAt: null } }),
      })
    }
  }

  if (movidos?.destino.creada || movidos?.destino.prendida) {
    const { destino } = movidos
    logAction({
      staffId: getContext()?.userId,
      venueId,
      action: destino.creada ? 'MENU_CATEGORY_CREATED' : 'MENU_CATEGORY_UPDATED',
      entity: 'MenuCategory',
      entityId: destino.id,
      data: {
        name: destino.name,
        ...(destino.prendida ? { active: true } : {}),
        automatica: true,
        motivo: 'productos quitados de otra categoría',
        desde: categoryId,
      },
    })
  }
  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MENU_CATEGORY_UPDATED',
    entity: 'MenuCategory',
    entityId: updatedCategory.id,
    data: {
      name: updatedCategory.name,
      // Sólo cuando el área cambió: de cuál a cuál (null = sin área).
      ...(data.reportArea !== undefined && updatedCategory.reportArea !== category.reportArea
        ? { reportArea: { from: category.reportArea, to: updatedCategory.reportArea } }
        : {}),
      // Los que se quitaron y a dónde pasaron (hz:5fad4f26:D11).
      ...(movidos
        ? { productosQuitados: { a: { id: movidos.destino.id, name: movidos.destino.name }, productos: movidos.productos } }
        : {}),
    },
  })

  return updatedCategory
}

/** Cuántos nombres de producto enseña el rechazo de «Eliminar categoría»; el total va aparte. */
const EJEMPLOS_EN_EL_RECHAZO = 5

/** «No se puede eliminar «Postres»: todavía tiene 7 productos (2 pausados): A, B y 5 más. …» */
export function rechazoConProductos(categoria: string, total: number, pausados: number, ejemplos: string[]): string {
  const uno = total === 1
  const cuantos = `${total} ${uno ? 'producto' : 'productos'}`
  const nota =
    pausados === 0
      ? ''
      : pausados === total
        ? uno
          ? ' (pausado)'
          : ' (todos pausados)'
        : ` (${pausados} ${pausados === 1 ? 'pausado' : 'pausados'})`
  const resto = total - ejemplos.length
  const lista = ejemplos.length > 0 ? `: ${ejemplos.join(', ')}${resto > 0 ? ` y ${resto} más` : ''}` : ''
  const avisoPausados = pausados > 0 ? ' Los pausados también cuentan.' : ''
  const accion = uno ? 'Muévelo a otra categoría o elimínalo' : 'Muévelos a otra categoría o elimínalos'
  return `No se puede eliminar «${categoria}»: todavía tiene ${cuantos}${nota}${lista}.${avisoPausados} ${accion} y vuelve a intentarlo.`
}

/** «No se puede eliminar «Postres»: tiene 2 subcategorías: Pays, Helados. …» */
export function rechazoConSubcategorias(categoria: string, subcategorias: string[]): string {
  const uno = subcategorias.length === 1
  const cuantas = uno ? '1 subcategoría' : `${subcategorias.length} subcategorías`
  return `No se puede eliminar «${categoria}»: tiene ${cuantas}: ${subcategorias.join(', ')}. ${uno ? 'Elimínala' : 'Elimínalas'} primero y vuelve a intentarlo.`
}

function rechazoPorSubcategorias(categoria: string, subcategorias: string[]): BadRequestError {
  return new BadRequestError(rechazoConSubcategorias(categoria, subcategorias), 'CATEGORY_HAS_SUBCATEGORIES', { subcategorias })
}

/**
 * «Eliminar categoría» (panel, y `/mobile` cuando no tiene nada vivo). Encargo bc1dcc (19-nov, Flautas Coyoacán): una categoría que
 * sólo guarda archivados o una familia no se puede borrar (RESTRICT) y antes sólo se APAGABA: el dueño la seguía viendo apagada y
 * con 0, sin poder distinguirla de una que apagó a propósito. Ahora, además de apagarla y sacarla de los menús (como antes), se
 * marca `deletedAt`: ESCONDIDA para el dueño. Para la caja, la tienda, los reportes y las reglas sigue siendo la misma categoría
 * apagada de antes. La base la vuelve a mostrar, apagada, si algo vivo cae en ella, y al prenderla (migración
 * `menu_category_eliminada`): nunca queda algo vivo donde el dueño no lo encuentra.
 */
export async function deleteMenuCategory(venueId: string, categoryId: string): Promise<MenuCategory> {
  const category = await prisma.menuCategory.findUnique({ where: { id: categoryId, venueId } })
  if (!category || category.deletedAt) {
    throw new NotFoundError(`Menu category with ID ${categoryId} not found in venue ${venueId}.`)
  }

  const { deletedCategory, conArchivados } = await prisma.$transaction(
    async tx => {
      // 1. Fuera de los menús ANTES de bloquear la categoría: el mismo orden que «Reemplazar menú» (asignaciones → categoría), así
      //    las dos no se esperan en círculo (Codex r1 #13). Si después se rechaza, la transacción lo deshace.
      await tx.menuCategoryAssignment.deleteMany({ where: { categoryId } })
      // 2. La categoría bloqueada: quien deja algo vivo dentro (alta, restauración) toma `FOR KEY SHARE` y espera a que esto
      //    termine (y entonces la vuelve a mostrar); si llegó primero, esto espera por él y lo ve al contar abajo.
      const filas = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "MenuCategory" WHERE id = ${categoryId} AND "venueId" = ${venueId} AND "deletedAt" IS NULL FOR UPDATE`
      if (filas.length === 0) throw new NotFoundError(`Menu category with ID ${categoryId} not found in venue ${venueId}.`)
      // Una asignación que entró mientras esperaba el candado (ya confirmada) también sale.
      await tx.menuCategoryAssignment.deleteMany({ where: { categoryId } })

      // 3. Plan 5 (D6, Ruling P5-R7): los productos ARCHIVADOS no cuentan — el dueño ya no los ve. Encargo 08cc59 (15-nov): el
      //    rechazo dice POR QUÉ, en español (el panel lo enseña tal cual o lo arma con `code`/`details`): cuántos productos
      //    quedan, cuántos pausados —los pausados cuentan y el dueño no los ve en el menú— y cuáles.
      const productCount = await tx.product.count({ where: { categoryId, deletedAt: null } })
      if (productCount > 0) {
        const [pausados, ejemplos] = await Promise.all([
          tx.product.count({ where: { categoryId, deletedAt: null, active: false } }),
          tx.product.findMany({
            where: { categoryId, deletedAt: null },
            select: { name: true },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take: EJEMPLOS_EN_EL_RECHAZO,
          }),
        ])
        const nombres = ejemplos.map(p => p.name)
        throw new BadRequestError(rechazoConProductos(category.name, productCount, pausados, nombres), 'CATEGORY_HAS_PRODUCTS', {
          productos: productCount,
          pausados,
          ejemplos: nombres,
        })
      }

      // 4. Una subcategoría que el dueño VE bloquea, como antes (una de OTRO negocio también, sin enseñar su nombre: el
      //    `parentId` se conecta por id; Codex r1-r2 de 08cc59: las apagadas siguen bloqueando). Una ya ELIMINADA no bloquea
      //    (`hz:nube0000:na33c25b`: antes bloqueaba al padre para siempre). Si una hija vuelve a mostrarse con su padre
      //    eliminado, la lista la enseña arriba (`listMenuCategoriesForVenue`): no hace falta soltarla ni bloquearla aquí.
      const hijas = await tx.menuCategory.findMany({
        where: { parentId: categoryId, deletedAt: null },
        select: { name: true, venueId: true },
        orderBy: { id: 'asc' },
        take: 50,
      })
      if (hijas.length > 0) {
        throw rechazoPorSubcategorias(
          category.name,
          hijas.map(h => (h.venueId === venueId ? h.name : 'una subcategoría de otro negocio')),
        )
      }

      // 5. Archivados o una familia (variantes, decisión 3a): `Product.categoryId` y `ProductGroup.categoryId` son RESTRICT ⇒ se
      //    apaga y se esconde. Con hijas ya eliminadas, también: borrarla de verdad escribiría en ellas (`parentId` SET NULL) y
      //    podría cruzarse con una importación o una limpieza que las tiene (Codex r3 R2). Sin nada, se borra.
      const conArchivados =
        (await tx.product.count({ where: { categoryId } })) > 0 ||
        (await tx.productGroup.count({ where: { categoryId } })) > 0 ||
        (await tx.menuCategory.count({ where: { parentId: categoryId } })) > 0
      if (conArchivados) {
        return {
          conArchivados,
          deletedCategory: await tx.menuCategory.update({
            where: { id: categoryId },
            data: { active: false, deletedAt: new Date() },
          }),
        }
      }
      return { conArchivados, deletedCategory: await tx.menuCategory.delete({ where: { id: categoryId } }) }
    },
    { timeout: 15_000 },
  )

  // Imagen en Firebase Storage: sólo al borrarla de verdad (eliminada con archivados, la conserva para cuando regrese). Sólo un
  // archivo de la carpeta de ESTE negocio: la URL la escribe quien edita y puede ser de otro (Codex r10 de demos).
  const slug = category.imageUrl ? (await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true } }))?.slug : null
  if (category.imageUrl && !conArchivados && slug && estaEnLaCarpetaDelNegocio(category.imageUrl, slug, venueId)) {
    logger.info(`🗑️  Deleting category image from storage: ${category.imageUrl}`)
    await deleteFileFromStorage(category.imageUrl).catch(error => {
      logger.error(`Failed to delete category image from storage: ${category.imageUrl}`, error)
    })
  }

  // 🔌 REAL-TIME: Broadcast category deletion via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastMenuCategoryDeleted(venueId, {
      categoryId: deletedCategory.id,
      categoryName: deletedCategory.name,
      action: 'DELETED',
      displayOrder: deletedCategory.displayOrder,
      active: deletedCategory.active,
      parentId: deletedCategory.parentId,
      affectedItemCount: 0, // No products since we validate empty before delete
    })

    logger.info('🔌 Menu category deleted event broadcasted', {
      venueId,
      categoryId: deletedCategory.id,
      categoryName: deletedCategory.name,
    })
  }

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MENU_CATEGORY_DELETED',
    entity: 'MenuCategory',
    entityId: deletedCategory.id,
    data: { name: deletedCategory.name, conservada: conArchivados },
  })

  return deletedCategory
}

export async function reorderMenuCategories(venueId: string, reorderData: ReorderMenuCategoriesDto): Promise<Prisma.BatchPayload[]> {
  const transactions = reorderData.map(item =>
    prisma.menuCategory.updateMany({
      where: { id: item.id, venueId, deletedAt: null }, // Ensure category belongs to the venue (y no está eliminada)
      data: { displayOrder: item.displayOrder },
    }),
  )
  // Note: updateMany doesn't throw if a record isn't found by default.
  // You might want to verify all IDs exist and belong to the venue before transaction for stricter validation.
  const result = await prisma.$transaction(transactions)

  logAction({ staffId: getContext()?.userId, venueId, action: 'MENU_CATEGORIES_REORDERED', entity: 'MenuCategory' })

  return result
}

// ==========================================
// MENU SERVICES
// ==========================================

/**
 * «¿Dónde se usa?» (Menú del aparato): un menú se usa en Aparatos, en la Tienda en línea o en los dos, nunca en ninguno. Para
 * no usarlo en ningún lado se apaga (`active: false`). Texto fijo, igual en ANDROID, iOS y DASHBOARD: no lo cambies aquí solo.
 */
export const MENU_SIN_USO_MESSAGE =
  'Elige al menos un lugar donde se usa el menú (Aparatos o Tienda en línea). Para no usarlo en ningún lado, apágalo.'

/**
 * Las categorías que un menú puede recibir: de ESTE negocio y no eliminadas, en el orden en que llegaron. Un formulario abierto
 * antes de un «Eliminar» no la vuelve a meter al menú (Codex r3 B3). Lo que sobra se descarta: el dueño ya no la ve.
 */
async function categoriasParaElMenu(venueId: string, categoryIds: string[]): Promise<string[]> {
  const unicas = [...new Set(categoryIds)]
  if (unicas.length === 0) return []
  const visibles = new Set(
    (
      await prisma.menuCategory.findMany({
        where: { venueId, deletedAt: null, id: { in: unicas } },
        select: { id: true },
        take: unicas.length,
      })
    ).map(c => c.id),
  )
  return categoryIds.filter(id => visibles.has(id))
}

/** La regla vive aquí y no en el esquema: al editar hay que combinar lo que llega con lo guardado. La base la refuerza con un CHECK. */
function assertMenuConUso(appliesToDevices: boolean, appliesToOnline: boolean): void {
  if (!appliesToDevices && !appliesToOnline) throw new BadRequestError(MENU_SIN_USO_MESSAGE, 'MENU_SIN_USO')
}

export async function createMenu(venueId: string, data: CreateMenuDto): Promise<Menu> {
  // «¿Dónde se usa?»: nacen las dos en true. Es `??` y no `||`: un false mandado se respeta.
  const appliesToDevices = data.appliesToDevices ?? true
  const appliesToOnline = data.appliesToOnline ?? true
  assertMenuConUso(appliesToDevices, appliesToOnline)

  const createData: Prisma.MenuCreateInput = {
    venue: { connect: { id: venueId } },
    name: data.name,
    description: data.description,
    type: data.type,
    displayOrder: data.displayOrder ?? 0,
    isDefault: data.isDefault ?? false,
    active: data.active ?? true,
    startDate: data.startDate,
    endDate: data.endDate,
    availableFrom: data.availableFrom,
    availableUntil: data.availableUntil,
    availableDays: data.availableDays ?? [],
    appliesToDevices,
    appliesToOnline,
  }

  // Handle category assignments if provided
  if (data.categoryIds) {
    const categoryIds = await categoriasParaElMenu(venueId, data.categoryIds)
    createData.categories = {
      create: categoryIds.map((categoryId, index) => ({
        categoryId,
        displayOrder: index, // Maintain order from selection
      })),
    }
  }

  const menu = await prisma.menu.create({
    data: createData,
    include: {
      categories: {
        orderBy: { displayOrder: 'asc' },
        include: {
          category: {
            include: {
              products: { where: { deletedAt: null } },
            },
          },
        },
      },
    },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MENU_CREATED',
    entity: 'Menu',
    entityId: menu.id,
    data: { name: menu.name },
  })

  return menu
}

export async function getMenuById(venueId: string, menuId: string): Promise<Menu> {
  const menu = await prisma.menu.findUnique({
    where: { id: menuId, venueId },
    include: {
      categories: {
        where: { category: { deletedAt: null } }, // una eliminada no sale en el menú (encargo bc1dcc)
        orderBy: { displayOrder: 'asc' },
        include: {
          category: {
            include: {
              products: {
                where: { deletedAt: null },
                orderBy: { displayOrder: 'asc' },
                include: {
                  modifierGroups: {
                    orderBy: { displayOrder: 'asc' },
                    include: {
                      group: {
                        include: {
                          modifiers: { where: { active: true }, orderBy: { id: 'asc' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  })

  if (!menu) {
    throw new NotFoundError(`Menu with ID ${menuId} not found in venue ${venueId}.`)
  }

  return menu
}

/** `actorStaffId`: quién edita, para que `MENU_UPDATED` (que trae el cambio de «¿Dónde se usa?») no quede anónimo. */
export async function updateMenu(venueId: string, menuId: string, data: UpdateMenuDto, actorStaffId?: string | null): Promise<Menu> {
  const menu = await prisma.menu.findUnique({
    where: { id: menuId, venueId },
  })

  if (!menu) {
    throw new NotFoundError(`Menu with ID ${menuId} not found in venue ${venueId}.`)
  }

  // «¿Dónde se usa?»: lo que llega se combina con lo guardado y sólo se rechaza el par resultante. Si el PATCH no menciona las
  // casillas (p. ej. `{ active: false }`) ni se revisan ni se tocan.
  // Si cambió una casilla, la bitácora guarda las dos antes y después: «Tienda en línea» cambia lo que vende la tienda.
  let cambioDeUso: Record<'antes' | 'despues', { appliesToDevices: boolean; appliesToOnline: boolean }> | null = null
  if (data.appliesToDevices !== undefined || data.appliesToOnline !== undefined) {
    const appliesToDevices = data.appliesToDevices ?? menu.appliesToDevices
    const appliesToOnline = data.appliesToOnline ?? menu.appliesToOnline
    assertMenuConUso(appliesToDevices, appliesToOnline)
    if (appliesToDevices !== menu.appliesToDevices || appliesToOnline !== menu.appliesToOnline) {
      cambioDeUso = {
        antes: { appliesToDevices: menu.appliesToDevices, appliesToOnline: menu.appliesToOnline },
        despues: { appliesToDevices, appliesToOnline },
      }
    }
  }
  const cambioUnaCasilla = cambioDeUso !== null

  const updateData: Prisma.MenuUpdateInput = {}

  // Update fields if provided
  if (data.name !== undefined) updateData.name = data.name
  if (data.description !== undefined) updateData.description = data.description
  if (data.type !== undefined) updateData.type = data.type
  if (data.displayOrder !== undefined) updateData.displayOrder = data.displayOrder
  if (data.isDefault !== undefined) updateData.isDefault = data.isDefault
  if (data.active !== undefined) updateData.active = data.active
  if (data.startDate !== undefined) updateData.startDate = data.startDate
  if (data.endDate !== undefined) updateData.endDate = data.endDate
  if (data.availableFrom !== undefined) updateData.availableFrom = data.availableFrom
  if (data.availableUntil !== undefined) updateData.availableUntil = data.availableUntil
  if (data.availableDays !== undefined) updateData.availableDays = data.availableDays
  if (data.appliesToDevices !== undefined) updateData.appliesToDevices = data.appliesToDevices
  if (data.appliesToOnline !== undefined) updateData.appliesToOnline = data.appliesToOnline

  // Update category assignments if categoryIds is provided
  if (data.categoryIds) {
    const categoryIds = await categoriasParaElMenu(venueId, data.categoryIds)
    // We use a transaction to delete all existing assignments and create new ones
    // This is the simplest way to sync categories and handle reordering
    const updatedMenu = await prisma.$transaction(async tx => {
      // 1. Update basic menu details
      if (Object.keys(updateData).length > 0) {
        await tx.menu.update({
          where: { id: menuId },
          data: updateData,
        })
      }

      // 2. Delete all existing category assignments
      await tx.menuCategoryAssignment.deleteMany({
        where: { menuId },
      })

      // 3. Create new assignments
      if (categoryIds.length > 0) {
        await tx.menuCategoryAssignment.createMany({
          data: categoryIds.map((categoryId, index) => ({
            menuId,
            categoryId,
            displayOrder: index, // Maintain order from selection
          })),
        })
      }

      // 4. Return updated menu with categories
      return tx.menu.findUniqueOrThrow({
        where: { id: menuId },
        include: {
          categories: {
            orderBy: { displayOrder: 'asc' },
            include: {
              category: {
                include: {
                  products: { where: { deletedAt: null } },
                },
              },
            },
          },
        },
      })
    })

    // La carta en línea vive en una caché de memoria: si cambió una casilla se limpia YA escrito el cambio (antes, una lectura en
    // vuelo podría volver a guardar la carta vieja).
    if (cambioUnaCasilla) clearPublicMenuCache(venueId)

    logAction({
      staffId: actorStaffId,
      venueId,
      action: 'MENU_UPDATED',
      entity: 'Menu',
      entityId: updatedMenu.id,
      data: { name: updatedMenu.name, ...cambioDeUso },
    })

    return updatedMenu
  }

  const updatedMenu = await prisma.menu.update({
    where: { id: menuId, venueId },
    data: updateData,
    include: {
      categories: {
        orderBy: { displayOrder: 'asc' },
        include: {
          category: {
            include: {
              products: { where: { deletedAt: null } },
            },
          },
        },
      },
    },
  })

  // Misma regla que arriba: sólo si cambió una casilla, y ya escrito el cambio.
  if (cambioUnaCasilla) clearPublicMenuCache(venueId)

  logAction({
    staffId: actorStaffId,
    venueId,
    action: 'MENU_UPDATED',
    entity: 'Menu',
    entityId: updatedMenu.id,
    data: { name: updatedMenu.name, ...cambioDeUso },
  })

  return updatedMenu
}

export async function deleteMenu(venueId: string, menuId: string): Promise<Menu> {
  const menu = await prisma.menu.findUnique({
    where: { id: menuId, venueId },
    include: {
      categories: { include: { category: { include: { products: true } } } },
    },
  })

  if (!menu) {
    throw new NotFoundError(`Menu with ID ${menuId} not found in venue ${venueId}.`)
  }

  // Check if it's the default menu
  if (menu.isDefault) {
    throw new BadRequestError('Cannot delete the default menu. Please set another menu as default first.')
  }

  // Delete menu (categories assignments will be deleted by cascade)
  const deletedMenu = await prisma.menu.delete({
    where: { id: menuId },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MENU_DELETED',
    entity: 'Menu',
    entityId: deletedMenu.id,
    data: { name: deletedMenu.name },
  })

  return deletedMenu
}

export async function cloneMenu(venueId: string, menuId: string, data: CloneMenuDto): Promise<Menu> {
  const originalMenu = await prisma.menu.findUnique({
    where: { id: menuId, venueId },
    include: {
      categories: {
        include: {
          category: true,
        },
      },
    },
  })

  if (!originalMenu) {
    throw new NotFoundError(`Menu with ID ${menuId} not found in venue ${venueId}.`)
  }

  // Get the highest display order for new menu
  const maxDisplayOrder = await prisma.menu.findFirst({
    where: { venueId },
    orderBy: { displayOrder: 'desc' },
    select: { displayOrder: true },
  })

  const newDisplayOrder = (maxDisplayOrder?.displayOrder ?? 0) + 1

  // Create the cloned menu
  const clonedMenu = await prisma.menu.create({
    data: {
      venue: { connect: { id: venueId } },
      name: data.name,
      description: originalMenu.description,
      type: originalMenu.type,
      displayOrder: newDisplayOrder,
      isDefault: false, // Cloned menu is never default
      active: originalMenu.active,
      startDate: originalMenu.startDate,
      endDate: originalMenu.endDate,
      availableFrom: originalMenu.availableFrom,
      availableUntil: originalMenu.availableUntil,
      availableDays: originalMenu.availableDays,
      // «¿Dónde se usa?»: el clon se usa donde se usaba el original.
      appliesToDevices: originalMenu.appliesToDevices,
      appliesToOnline: originalMenu.appliesToOnline,
    },
  })

  // Clone category assignments if copyCategories is true
  if (data.copyCategories && originalMenu.categories.length > 0) {
    const categoryAssignments = originalMenu.categories.map(assignment => ({
      menuId: clonedMenu.id,
      categoryId: assignment.categoryId,
      displayOrder: assignment.displayOrder,
    }))

    // Una que eliminaron mientras se clonaba no se copia (la base la rechazaría).
    const vivas = new Set(
      (
        await prisma.menuCategory.findMany({
          where: { venueId, deletedAt: null, id: { in: categoryAssignments.map(a => a.categoryId) } },
          select: { id: true },
          take: categoryAssignments.length,
        })
      ).map(c => c.id),
    )
    await prisma.menuCategoryAssignment.createMany({
      data: categoryAssignments.filter(a => vivas.has(a.categoryId)),
    })
  }

  // Return the cloned menu with its categories
  const result = await getMenuById(venueId, clonedMenu.id)

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MENU_CLONED',
    entity: 'Menu',
    entityId: clonedMenu.id,
    data: { name: clonedMenu.name },
  })

  return result
}

export async function reorderMenus(venueId: string, reorderData: ReorderMenusDto): Promise<Prisma.BatchPayload[]> {
  const transactions = reorderData.map(item =>
    prisma.menu.updateMany({
      where: { id: item.id, venueId },
      data: { displayOrder: item.displayOrder },
    }),
  )

  const result = await prisma.$transaction(transactions)

  logAction({ staffId: getContext()?.userId, venueId, action: 'MENUS_REORDERED', entity: 'Menu' })

  return result
}

export async function assignCategoryToMenu(venueId: string, menuId: string, data: AssignCategoryToMenuDto): Promise<any> {
  // Verify menu exists and belongs to venue
  const menu = await prisma.menu.findUnique({
    where: { id: menuId, venueId },
  })

  if (!menu) {
    throw new NotFoundError(`Menu with ID ${menuId} not found in venue ${venueId}.`)
  }

  // Verify category exists and belongs to venue (una eliminada no vuelve a un menú por aquí)
  const category = await prisma.menuCategory.findUnique({
    where: { id: data.categoryId, venueId, deletedAt: null },
  })

  if (!category) {
    throw new NotFoundError(`Category with ID ${data.categoryId} not found in venue ${venueId}.`)
  }

  // Check if assignment already exists
  const existingAssignment = await prisma.menuCategoryAssignment.findUnique({
    where: {
      menuId_categoryId: {
        menuId: menuId,
        categoryId: data.categoryId,
      },
    },
  })

  if (existingAssignment) {
    throw new BadRequestError(`Category ${data.categoryId} is already assigned to menu ${menuId}.`)
  }

  // Create the assignment
  return prisma.menuCategoryAssignment.create({
    data: {
      menuId: menuId,
      categoryId: data.categoryId,
      displayOrder: data.displayOrder ?? 0,
    },
    include: {
      category: true,
      menu: true,
    },
  })
}

export async function removeCategoryFromMenu(venueId: string, menuId: string, categoryId: string): Promise<void> {
  // Verify menu exists and belongs to venue
  const menu = await prisma.menu.findUnique({
    where: { id: menuId, venueId },
  })

  if (!menu) {
    throw new NotFoundError(`Menu with ID ${menuId} not found in venue ${venueId}.`)
  }

  // Find and delete the assignment
  const assignment = await prisma.menuCategoryAssignment.findUnique({
    where: {
      menuId_categoryId: {
        menuId: menuId,
        categoryId: categoryId,
      },
    },
  })

  if (!assignment) {
    throw new NotFoundError(`Category ${categoryId} is not assigned to menu ${menuId}.`)
  }

  await prisma.menuCategoryAssignment.delete({
    where: {
      menuId_categoryId: {
        menuId: menuId,
        categoryId: categoryId,
      },
    },
  })
}

// ==========================================
// MODIFIER GROUPS & MODIFIERS SERVICES
// ==========================================

type ModifierGroupQuery = {
  page?: number
  limit?: number
  search?: string
  active?: boolean
  sortBy?: 'name' | 'displayOrder' | 'createdAt' | 'updatedAt'
  sortOrder?: 'asc' | 'desc'
}

/** Lo que la ficha del extra necesita del platillo ligado para enseñarlo y avisar si dejó de llevar inventario (encargo 27771e). */
const LINKED_PRODUCT_SELECT = {
  id: true,
  name: true,
  trackInventory: true,
  inventoryMethod: true,
  soldByWeight: true,
  active: true,
  deletedAt: true,
} as const

export async function getModifierGroups(venueId: string, query: ModifierGroupQuery = {}): Promise<ModifierGroup[]> {
  const { page, limit, search, active, sortBy, sortOrder } = query

  const where: Prisma.ModifierGroupWhereInput = {
    venueId,
    ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
    active: active ?? true, // D16: un grupo borrado queda archivado; sólo sale si se pide `active=false` a propósito
  }

  const order: Record<string, 'asc' | 'desc'> = {}
  if (sortBy) {
    order[sortBy] = sortOrder ?? 'asc'
  } else {
    order['displayOrder'] = 'asc'
  }

  const args: Prisma.ModifierGroupFindManyArgs = {
    where,
    orderBy: order as any,
    include: {
      modifiers: {
        // El orden en que se capturaron, como en la tienda en línea: sin esto, editar un extra lo mandaba al final (hz:e6676f0f:D1).
        orderBy: { id: 'asc' },
        include: {
          // ✅ WORLD-CLASS: Include raw material info for inventory tracking
          rawMaterial: {
            select: { id: true, name: true, unit: true, currentStock: true },
          },
          // Extra ligado a un platillo del menú (encargo 27771e). Campo nuevo y opcional: las apps viejas lo ignoran.
          linkedProduct: { select: LINKED_PRODUCT_SELECT },
        },
      },
    },
  }
  if (page && limit) {
    args.skip = (page - 1) * limit
    args.take = limit
  }

  return prisma.modifierGroup.findMany(args)
}

export async function createModifierGroup(venueId: string, data: CreateModifierGroupDto): Promise<ModifierGroup> {
  // hz:5fad4f26:D8: un grupo obligatorio que la caja no puede cumplir no se crea (las opciones del alta aún no tienen tope).
  const motivo = motivoDeMinimoInalcanzable(
    {
      required: data.required ?? false,
      allowMultiple: data.allowMultiple ?? false,
      allowRepeat: data.allowRepeat ?? false,
      minSelections: data.minSelections ?? 0,
      maxSelections: data.maxSelections ?? null,
    },
    (data.modifiers ?? []).map(m => ({ active: m.active ?? true, maxQuantity: null })),
  )
  if (motivo) throw new BadRequestError(motivo)

  const created = await crearYMarcar('create_modifier_group', db =>
    db.modifierGroup.create({
      data: {
        venue: { connect: { id: venueId } },
        name: data.name,
        description: data.description ?? undefined,
        required: data.required ?? false,
        allowMultiple: data.allowMultiple ?? false,
        allowRepeat: data.allowRepeat ?? false,
        minSelections: data.minSelections ?? 0,
        maxSelections: data.maxSelections ?? undefined,
        displayOrder: data.displayOrder ?? 0,
        active: data.active ?? true,
        ...(data.modifiers && data.modifiers.length
          ? {
              modifiers: {
                create: data.modifiers.map(m => ({
                  name: m.name,
                  price: m.price,
                  active: m.active ?? true,
                  sku: m.sku ?? null,
                })),
              },
            }
          : {}),
      },
      include: { modifiers: { orderBy: { id: 'asc' } } },
    }),
  )

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MODIFIER_GROUP_CREATED',
    entity: 'ModifierGroup',
    entityId: created.id,
    data: { name: created.name },
  })

  return created
}

export async function getModifierGroupById(venueId: string, modifierGroupId: string): Promise<ModifierGroup & { modifiers: Modifier[] }> {
  const group = await prisma.modifierGroup.findFirst({
    where: { id: modifierGroupId, venueId, active: true },
    include: {
      modifiers: {
        // El orden en que se capturaron, como en la tienda en línea: sin esto, editar un extra lo mandaba al final (hz:e6676f0f:D1).
        orderBy: { id: 'asc' },
        include: {
          rawMaterial: {
            select: { id: true, name: true, unit: true, currentStock: true },
          },
          linkedProduct: { select: LINKED_PRODUCT_SELECT },
        },
      },
    },
  })

  if (!group) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }
  return group
}

export async function updateModifierGroup(
  venueId: string,
  modifierGroupId: string,
  data: UpdateModifierGroupDto,
): Promise<ModifierGroup & { modifiers: Modifier[] }> {
  const existing = await prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true } })
  if (!existing) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }

  const updateData: Prisma.ModifierGroupUpdateInput = {}
  if (data.name !== undefined) updateData.name = data.name
  if (data.description !== undefined) updateData.description = data.description
  if (data.required !== undefined) updateData.required = data.required
  if (data.allowMultiple !== undefined) updateData.allowMultiple = data.allowMultiple
  if (data.allowRepeat !== undefined) updateData.allowRepeat = data.allowRepeat
  if (data.minSelections !== undefined) updateData.minSelections = data.minSelections
  if (data.maxSelections !== undefined) updateData.maxSelections = data.maxSelections
  if (data.displayOrder !== undefined) updateData.displayOrder = data.displayOrder
  if (data.active !== undefined) updateData.active = data.active

  // Note: Modifiers should be managed via dedicated endpoints (create/update/delete modifier)

  // hz:5fad4f26:D8: si cambia lo que la caja exige o deja elegir, se revisa bajo el candado del grupo y en la misma transacción.
  const tocaElMinimo = (['required', 'allowMultiple', 'allowRepeat', 'minSelections', 'maxSelections'] as const).some(
    campo => data[campo] !== undefined,
  )

  // D16: `active: true` también aquí, para que un PATCH que llegó justo tras un DELETE no resucite el grupo.
  const updated = await prisma
    .$transaction(async tx => {
      if (tocaElMinimo) {
        await revisarMinimoBajoCandado(tx, modifierGroupId, antes => {
          // hz:5fad4f26:D8 (Codex r2, r3 y r4): el POS oculta «Mín» al apagar «Permitir múltiples» y no lo manda. Al PASAR de varias
          // a una sola, un mínimo de 2 o más ya no se puede cumplir: queda en 1 si el grupo sigue obligatorio y en 0 si quedó opcional
          // (si no, la TPV lo seguiría pidiendo). Un mínimo de 0 o 1 se respeta, y renombrar un grupo que ya era de una sola opción no
          // lo toca. Se decide aquí, bajo el candado.
          // hz:5fad4f26:D10 (Codex r1 #4): sólo si la petición OMITE el máximo (el POS lo oculta). Quien manda el máximo (el DASHBOARD)
          // ve los dos números: bajarlo a 1 con un mínimo de 2 se rechaza abajo, no se corrige en silencio.
          if (
            data.allowMultiple === false &&
            antes.grupo.allowMultiple &&
            data.minSelections === undefined &&
            data.maxSelections === undefined &&
            antes.grupo.minSelections > 1
          ) {
            updateData.minSelections = (data.required ?? antes.grupo.required) ? 1 : 0
          }
          return {
            grupo: {
              required: data.required ?? antes.grupo.required,
              allowMultiple: data.allowMultiple ?? antes.grupo.allowMultiple,
              allowRepeat: data.allowRepeat ?? antes.grupo.allowRepeat,
              minSelections: (updateData.minSelections as number | undefined) ?? antes.grupo.minSelections,
              maxSelections: data.maxSelections !== undefined ? data.maxSelections : antes.grupo.maxSelections,
            } satisfies ReglaDelGrupo,
            opciones: antes.opciones,
          }
        })
      }
      return tx.modifierGroup.update({
        where: { id: modifierGroupId, active: true },
        data: updateData,
        include: { modifiers: { orderBy: { id: 'asc' } } },
      })
    })
    .catch((e: unknown) => {
      if ((e as { code?: string }).code === 'P2025')
        throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
      throw e
    })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MODIFIER_GROUP_UPDATED',
    entity: 'ModifierGroup',
    entityId: updated.id,
    data: { name: updated.name },
  })

  return updated
}

/**
 * «Repetir la misma opción» y los topes de varias opciones del grupo, JUNTOS: una transacción bajo el candado del grupo que revisa
 * el estado final contra el de antes (hz:5fad4f26:D8, Codex r2). Cambiarlos uno por uno podía rechazar un paso intermedio y dejar
 * el grupo a medias. Lo usa la MCP `configure_modifier_repeat`.
 */
export async function ajustarRepeticionDelGrupo(
  venueId: string,
  modifierGroupId: string,
  cambios: { allowRepeat?: boolean; topes: ReadonlyArray<{ id: string; maxQuantity: number | null }> },
): Promise<void> {
  const group = await prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true } })
  if (!group) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }
  await prisma.$transaction(async tx => {
    // Codex r3 y r4: primero, bajo el candado, que el grupo y las opciones pedidas sigan vivos (si alguien los archivó en medio, 404
    // con ese motivo, no el del mínimo); luego la revisión del mínimo; luego las escrituras.
    await tx.$queryRaw`SELECT id FROM "ModifierGroup" WHERE id = ${modifierGroupId} FOR UPDATE`
    const vivo = await tx.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true }, select: { id: true } })
    if (!vivo) throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
    const ids = [...new Set(cambios.topes.map(t => t.id))]
    if (ids.length > 0) {
      const activas = await tx.modifier.count({ where: { id: { in: ids }, groupId: modifierGroupId, active: true } })
      if (activas !== ids.length) throw new NotFoundError('Esa opción ya no está activa en el grupo: vuelve a consultar el grupo.')
    }
    await revisarMinimoBajoCandado(tx, modifierGroupId, antes => ({
      grupo: { ...antes.grupo, allowRepeat: cambios.allowRepeat ?? antes.grupo.allowRepeat },
      opciones: antes.opciones.map(o => {
        const tope = cambios.topes.find(t => t.id === o.id)
        return tope ? { ...o, maxQuantity: tope.maxQuantity } : o
      }),
    }))
    if (cambios.allowRepeat !== undefined) {
      await tx.modifierGroup.update({ where: { id: modifierGroupId, active: true }, data: { allowRepeat: cambios.allowRepeat } })
    }
    for (const tope of cambios.topes) {
      const { count } = await tx.modifier.updateMany({
        where: { id: tope.id, groupId: modifierGroupId, active: true },
        data: { maxQuantity: tope.maxQuantity },
      })
      if (count !== 1) throw new NotFoundError('Esa opción ya no está activa en el grupo: vuelve a consultar el grupo.')
    }
  })
  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MODIFIER_GROUP_UPDATED',
    entity: 'ModifierGroup',
    entityId: modifierGroupId,
    data: { name: group.name, ...(cambios.allowRepeat !== undefined ? { allowRepeat: cambios.allowRepeat } : {}), topes: cambios.topes },
  })
}

export async function deleteModifierGroup(venueId: string, modifierGroupId: string): Promise<void> {
  const existing = await prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true } })
  if (!existing) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }

  // D16 (founder, 9-nov, A): se ARCHIVA. Borrarlo de verdad arrastraba sus extras: cambiaba el precio de una liga ya enviada
  // (PaymentLinkItemModifier en CASCADE), se los quitaba al reporte (OrderItemModifier en SET NULL), borraba su historial de
  // precios y hacía rechazar una venta sin red que los trajera. Sus enlaces a productos sí se van: sin ellos nadie lo ofrece,
  // y un grupo obligatorio sin opciones trabaría la venta.
  // Codex #3 y D16: el negocio primero y `NO KEY UPDATE`, para esperar a todo escritor de extras (toman `FOR SHARE`) sin frenar las
  // ventas (su FK sólo pide `KEY SHARE`). Si no, un enlace que una edición recrea a media operación se quedaría en un grupo archivado.
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${venueId} FOR NO KEY UPDATE`
    // hz:5fad4f26:D8 (Codex r1): la fila del grupo ANTES que sus opciones, en el mismo orden que quien apaga una opción; si no, las
    // dos transacciones pueden quedar esperándose.
    await tx.$queryRaw`SELECT id FROM "ModifierGroup" WHERE id = ${modifierGroupId} FOR UPDATE`
    await tx.productGroupModifierGroup.deleteMany({ where: { modifierGroupId } })
    await tx.productModifierGroup.deleteMany({ where: { groupId: modifierGroupId } })
    await tx.modifier.updateMany({ where: { groupId: modifierGroupId }, data: { active: false } })
    await tx.modifierGroup.update({ where: { id: modifierGroupId }, data: { active: false } })
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MODIFIER_GROUP_DELETED',
    entity: 'ModifierGroup',
    entityId: existing.id,
    data: { name: existing.name },
  })
}

async function findVenueRawMaterialForModifier(venueId: string, rawMaterialId: string) {
  const rawMaterial = await prisma.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId },
    select: { id: true, name: true, unit: true, avgCostPerUnit: true },
  })
  if (!rawMaterial) {
    throw new NotFoundError('No se encontró este insumo: pudo borrarse o archivarse. Actualiza la pantalla.')
  }
  return rawMaterial
}

/**
 * Candado de plan de «Este extra es un platillo del menú» — el ÚNICO lugar del SERVIDOR (lo leen el alta/edición de abajo y la
 * herramienta MCP `link_modifier_to_menu_item`). Founder, 20-nov-2026 (opción A): Pro y Premium, el mismo plan que el reporte
 * «Ventas por artículo» (`ADVANCED_REPORTS`, que no está en `PREMIUM_ONLY_CODES`). Antes era Premium (`INVENTORY_TRACKING`).
 * Que la liga DESCUENTE inventario sigue siendo Premium: depende de que el platillo lleve inventario, que se prende con Premium.
 * `null` = todos los planes. Espejo visual: `LINKED_PRODUCT_FEATURE` en
 * avoqado-web-dashboard/src/pages/Menu/Modifiers/LinkedProductField.tsx.
 */
export const LIGA_DE_EXTRA_PLAN: { feature: string; plan: string } | null = { feature: 'ADVANCED_REPORTS', plan: 'Pro' }

/**
 * Que la liga DESCUENTE inventario sigue siendo Premium (founder, 20-nov: «descontar inventario sigue siendo Premium como hoy»).
 * Ligar un platillo que lleva inventario (y por tanto se descontaría) pide este plan; uno sin inventario sólo pide
 * {@link LIGA_DE_EXTRA_PLAN} y sólo cuenta (Codex r1 #1: si no, un negocio Pro que bajó de Premium ligaba platillos que descuentan).
 */
export const LIGA_QUE_DESCUENTA_PLAN = { feature: 'INVENTORY_TRACKING', plan: 'Premium' } as const

/**
 * Extra ligado a un PLATILLO del menú (encargo 27771e; founder, 16-nov-2026: como Fudo y Toast). Valida el platillo que se quiere
 * ligar y devuelve su costo por porción. El plan ({@link LIGA_DE_EXTRA_PLAN}) sólo se pide para PONERLO: quitarlo nunca lo pide, para
 * que bajar de plan no deje el extra atorado. Mismo negocio, no borrado y que no se venda por kilo (descontar «1» sería adivinar 1 kg).
 * Sin inventario también se liga (founder «B», 20-nov, Flautas): no descuenta nada, no lleva costo (no mueve ningún número de
 * inventario ni de costos) y sus unidades sólo cuentan en «Ventas por artículo» como «Dentro de paquete». Uno CON inventario se
 * descontaría: pide además {@link LIGA_QUE_DESCUENTA_PLAN}.
 */
async function findLinkableProductForModifier(
  venueId: string,
  productId: string,
  /** Lo que la vista previa le prometió al operador (MCP): si el inventario del platillo cambió desde entonces, no se guarda (Codex r3 #7). */
  esperaQueDescuente?: boolean,
) {
  if (LIGA_DE_EXTRA_PLAN && !(await venueHasFeatureAccess(venueId, LIGA_DE_EXTRA_PLAN.feature))) {
    // A8: con una vigente v2, el plan que la trae; con la v1, «Pro» literal (el código de abajo no cambia).
    // `null` (Codex código r1 #10): con una v2 ningún plan en venta la trae; no se recomienda un plan retirado.
    // Ola r5 (E, coherencia r3 #4): el plan que la compra le vendería a ESTE negocio; nunca «Sube a» su mismo plan si su versión no la trae.
    const plan = await nombreDelPlanParaTexto(LIGA_DE_EXTRA_PLAN.feature, LIGA_DE_EXTRA_PLAN.plan, venueId)
    throw new AppError(
      plan === null
        ? 'Ligar un extra a un producto del menú ya no se incluye en los planes.'
        : plan === 'ESCRIBENOS'
          ? 'Ligar un extra a un producto del menú no está en tu plan. Escríbenos para agregarlo.'
          : `Ligar un extra a un producto del menú es parte del plan ${plan}. Sube a ${plan} para usarlo.`,
      403,
      true,
      'MODIFIER_LINK_REQUIRES_PREMIUM', // código fijo aunque cambie el plan: los clientes ya lo leen
    )
  }
  const product = await prisma.product.findFirst({
    where: { id: productId, venueId, deletedAt: null },
    select: {
      id: true,
      name: true,
      trackInventory: true,
      inventoryMethod: true,
      soldByWeight: true,
      cost: true,
      recipe: { select: { totalCost: true } },
    },
  })
  if (!product) {
    throw new NotFoundError('Ese producto no existe en este negocio.', 'MODIFIER_LINK_PRODUCT_NOT_FOUND')
  }
  if (product.soldByWeight) {
    throw new BadRequestError(
      `«${product.name}» se vende por kilo: un extra no puede descontarlo. Elige un producto que se venda por pieza.`,
      'MODIFIER_LINK_SOLD_BY_WEIGHT',
    )
  }
  const method = product.trackInventory ? (product.inventoryMethod ?? (product.recipe ? 'RECIPE' : null)) : null
  if (esperaQueDescuente !== undefined && !!method !== esperaQueDescuente) {
    throw new AppError(
      `El inventario de «${product.name}» cambió desde la vista previa: ahora el extra ${method ? 'lo descontaría' : 'sólo contaría (no descuenta)'}. Vuelve a consultar y confirma el cambio actualizado.`,
      409,
      true,
      'MODIFIER_LINK_EFFECT_CHANGED',
    )
  }
  if (method && !(await venueHasFeatureAccess(venueId, LIGA_QUE_DESCUENTA_PLAN.feature))) {
    const plan = await nombreDelPlanParaTexto(LIGA_QUE_DESCUENTA_PLAN.feature, LIGA_QUE_DESCUENTA_PLAN.plan, venueId)
    throw new AppError(
      plan === null
        ? `«${product.name}» lleva inventario: que un extra lo descuente ya no se incluye en los planes. Liga un producto sin inventario (sólo cuenta en el reporte).`
        : plan === 'ESCRIBENOS'
          ? `«${product.name}» lleva inventario: que un extra lo descuente no está en tu plan. Liga un producto sin inventario (sólo cuenta en el reporte) o escríbenos para agregarlo.`
          : `«${product.name}» lleva inventario: que un extra lo descuente es del plan ${plan}. Liga un producto sin inventario (sólo cuenta en el reporte) o sube a ${plan}.`,
      403,
      true,
      'MODIFIER_LINK_DEDUCT_REQUIRES_PREMIUM',
    )
  }
  // Sin inventario no hay costo: la liga sólo cuenta (el extra no debe mover los reportes de costo).
  const cost = !method ? null : method === 'RECIPE' ? (product.recipe?.totalCost ?? null) : (product.cost ?? null)
  return { id: product.id, name: product.name, cost: cost != null ? new Prisma.Decimal(cost) : null }
}

/** Página del buscador de platillos para ligar (encargo 27771e): 20 por omisión, 50 como tope impuesto por el servidor. */
export const LINKABLE_PRODUCTS_PAGE = 20
export const LINKABLE_PRODUCTS_MAX = 50

/**
 * Busca los platillos del negocio que un extra puede «ser» (encargo 27771e). Acotado en el servidor: búsqueda por nombre, orden fijo
 * (nombre, id), página con cursor y el total de coincidencias, para que el selector nunca baje el menú entero. Devuelve también los que
 * no se pueden ligar con su motivo, para que la pantalla los enseñe en gris: por kilo, o con inventario en un negocio sin
 * {@link LIGA_QUE_DESCUENTA_PLAN}. Uno sin inventario sí se liga (founder «B», 20-nov): viaja con `inventoryMethod: null` para que la
 * pantalla diga que sólo cuenta en el reporte.
 */
export async function searchLinkableProducts(venueId: string, query: { search?: string; cursor?: string; limit?: number }) {
  const take = Math.min(Math.max(query.limit ?? LINKABLE_PRODUCTS_PAGE, 1), LINKABLE_PRODUCTS_MAX)
  const where: Prisma.ProductWhereInput = {
    venueId,
    deletedAt: null,
    ...(query.search ? { name: { contains: query.search, mode: 'insensitive' } } : {}),
  }
  const [total, filas, puedeDescontar] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        active: true,
        trackInventory: true,
        inventoryMethod: true,
        soldByWeight: true,
        recipe: { select: { id: true } },
        category: { select: { name: true } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    }),
    venueHasFeatureAccess(venueId, LIGA_QUE_DESCUENTA_PLAN.feature),
  ])
  const hasMore = filas.length > take
  const pagina = filas.slice(0, take)
  return {
    data: pagina.map(p => {
      const method = p.trackInventory ? (p.inventoryMethod ?? (p.recipe ? 'RECIPE' : null)) : null
      const blockedReason = p.soldByWeight ? 'SOLD_BY_WEIGHT' : method && !puedeDescontar ? 'DEDUCT_NEEDS_PREMIUM' : null
      return {
        id: p.id,
        name: p.name,
        active: p.active,
        categoryName: p.category?.name ?? null,
        inventoryMethod: method,
        linkable: blockedReason === null,
        blockedReason,
      }
    }),
    total,
    hasMore,
    nextCursor: hasMore ? pagina[pagina.length - 1].id : null,
  }
}

const linkAndRawMaterialError = () =>
  new BadRequestError(
    'Un extra descuenta un insumo o un producto del menú, no los dos. Quita uno antes de poner el otro.',
    'MODIFIER_LINK_AND_RAW_MATERIAL',
  )

/**
 * Costo de un extra: su cantidad, en la unidad del insumo, por el costo promedio (hz:00e03653:D10: 30 g de un insumo de $100/kg son $3;
 * sin convertir salían $3,000). `null` = no hay costo que calcular: falta la cantidad, o esa unidad no se convierte (ml de algo en kilos).
 */
function modifierCost(
  rawMaterial: { avgCostPerUnit: Prisma.Decimal; unit: Unit } | null,
  quantityPerUnit: Prisma.Decimal | number | null | undefined,
  unit: Unit | null | undefined,
): Prisma.Decimal | null {
  if (!rawMaterial || !quantityPerUnit) return null
  return quantityInUnit(quantityPerUnit, unit, rawMaterial.unit)?.mul(rawMaterial.avgCostPerUnit) ?? null
}

/**
 * hz:e8c8a280:D4: un extra en mililitros de un insumo que se guarda en kilos se guardaba callado, y al vender ese insumo no bajaba nunca.
 * Sin unidad propia (`null`) la cantidad va en la del insumo.
 */
function assertUnidadDelExtraSeConvierte(
  nombreDelExtra: string,
  unit: Unit | null | undefined,
  rawMaterial: { name: string; unit: Unit },
): void {
  if (!unit || areUnitsCompatible(unit, rawMaterial.unit)) return
  const unidad = getUnitAbbreviation(rawMaterial.unit)
  throw new BadRequestError(
    `El insumo «${rawMaterial.name}» se guarda en ${unidad} y la unidad del extra «${nombreDelExtra}» es de otro tipo: al venderlo no bajaría del inventario. Elige una unidad que se convierta a ${unidad}.`,
    'MODIFIER_UNIT_INCOMPATIBLE',
  )
}

/**
 * `Modifier.cost` es Decimal(10,4): una cantidad que sí cabe por un insumo caro (o un platillo ligado de $1,000,000) no cabía y la base
 * contestaba un 500 (hz:090f52b0:D2). Se revisa lo que de verdad se va a GUARDAR, justo antes de escribir (Codex D2 r2 #4).
 */
function assertCostoDelExtraCabe(cost: Prisma.ModifierUpdateInput['cost']): void {
  // Aquí sólo se le asigna un Decimal o null; las formas `{ set }` de Prisma no las escribe este archivo.
  const guardable = Prisma.Decimal.isDecimal(cost) || typeof cost === 'number' || typeof cost === 'string'
  if (!guardable || fitsRecipeCostColumnV1(cost)) return
  throw new BadRequestError(
    'El costo del extra (cantidad × costo del insumo, o el del producto ligado) no cabe: el máximo es $999,999.99. Revisa la cantidad o la unidad.',
    'MODIFIER_COST_TOO_LARGE',
  )
}

export async function createModifier(venueId: string, modifierGroupId: string, data: CreateModifierDto): Promise<Modifier> {
  const group = await prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true } })
  if (!group) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }

  if (data.rawMaterialId && data.linkedProductId) throw linkAndRawMaterialError()
  const rawMaterial = data.rawMaterialId ? await findVenueRawMaterialForModifier(venueId, data.rawMaterialId) : null
  if (rawMaterial) assertUnidadDelExtraSeConvierte(data.name, data.unit, rawMaterial)
  const linkedProduct = data.linkedProductId ? await findLinkableProductForModifier(venueId, data.linkedProductId) : null
  assertCostoDelExtraCabe(rawMaterial ? modifierCost(rawMaterial, data.quantityPerUnit, data.unit) : linkedProduct?.cost)

  const modifier = await prisma.modifier.create({
    data: {
      group: { connect: { id: modifierGroupId } },
      name: data.name,
      price: data.price,
      active: data.active ?? true,
      sku: data.sku ?? null,
      durationMin: data.durationMin ?? null,
      maxQuantity: data.maxQuantity ?? null,
      ...(rawMaterial
        ? {
            rawMaterial: { connect: { id: rawMaterial.id } },
            quantityPerUnit: data.quantityPerUnit ?? null,
            unit: data.unit ?? null,
            ...(data.inventoryMode ? { inventoryMode: data.inventoryMode } : {}),
            cost: modifierCost(rawMaterial, data.quantityPerUnit, data.unit),
          }
        : {}),
      ...(linkedProduct ? { linkedProduct: { connect: { id: linkedProduct.id } }, cost: linkedProduct.cost } : {}),
    },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MODIFIER_CREATED',
    entity: 'Modifier',
    entityId: modifier.id,
    data: { name: modifier.name, ...(linkedProduct ? { linkedProduct: { id: linkedProduct.id, name: linkedProduct.name } } : {}) },
  })

  return modifier
}

export async function getModifierById(venueId: string, modifierGroupId: string, modifierId: string): Promise<Modifier> {
  const group = await prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true } })
  if (!group) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }

  const modifier = await prisma.modifier.findFirst({
    where: { id: modifierId, groupId: modifierGroupId },
    include: {
      rawMaterial: {
        select: { id: true, name: true, unit: true, currentStock: true },
      },
      linkedProduct: { select: LINKED_PRODUCT_SELECT },
    },
  })
  if (!modifier) {
    throw new NotFoundError(`Modifier with ID ${modifierId} not found in group ${modifierGroupId}.`)
  }
  return modifier
}

export async function updateModifier(
  venueId: string,
  modifierGroupId: string,
  modifierId: string,
  data: UpdateModifierDto,
  /** Sólo la MCP: el efecto que el operador confirmó (contar o descontar). La REST no lo manda. */
  opciones?: { linkedDeducts?: boolean },
): Promise<Modifier> {
  const group = await prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true } })
  if (!group) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }

  const existing = await prisma.modifier.findFirst({ where: { id: modifierId, groupId: modifierGroupId } })
  if (!existing) {
    throw new NotFoundError(`Modifier with ID ${modifierId} not found in group ${modifierGroupId}.`)
  }

  const updateData: Prisma.ModifierUpdateInput = {}
  if (data.name !== undefined) updateData.name = data.name
  if (data.price !== undefined) updateData.price = data.price
  if (data.active !== undefined) updateData.active = data.active
  if (data.sku !== undefined) updateData.sku = data.sku
  if (data.durationMin !== undefined) updateData.durationMin = data.durationMin
  if (data.maxQuantity !== undefined) updateData.maxQuantity = data.maxQuantity

  // Insumo o platillo ligado, nunca los dos (encargo 27771e): se mira lo que QUEDARÍA guardado tras esta petición.
  const effectiveRawMaterialId = data.rawMaterialId === undefined ? existing.rawMaterialId : data.rawMaterialId
  const effectiveLinkedProductId = data.linkedProductId === undefined ? existing.linkedProductId : data.linkedProductId
  if (effectiveRawMaterialId && effectiveLinkedProductId) throw linkAndRawMaterialError()

  let linkedProduct: Awaited<ReturnType<typeof findLinkableProductForModifier>> | null = null
  // Re-mandar el MISMO platillo es no tocarlo: no pide el plan otra vez (un negocio que bajó de plan sigue editando el precio).
  if (data.linkedProductId !== undefined && data.linkedProductId !== existing.linkedProductId) {
    if (data.linkedProductId !== null) {
      linkedProduct = await findLinkableProductForModifier(venueId, data.linkedProductId, opciones?.linkedDeducts)
      updateData.linkedProduct = { connect: { id: linkedProduct.id } }
      updateData.cost = linkedProduct.cost
    } else {
      updateData.linkedProduct = { disconnect: true }
      // Sin platillo ni insumo no hay costo; con insumo, el costo lo calcula su bloque de abajo.
      if (!effectiveRawMaterialId) updateData.cost = null
    }
  }

  // ✅ WORLD-CLASS: Inventory configuration for modifiers (Toast/Square pattern)
  let needsCostRecalculation = false
  let rawMaterialForCost: { name: string; avgCostPerUnit: Prisma.Decimal; unit: Unit } | null = null

  if (data.rawMaterialId !== undefined) {
    // Validate raw material exists in the venue if provided
    if (data.rawMaterialId !== null) {
      rawMaterialForCost = await findVenueRawMaterialForModifier(venueId, data.rawMaterialId)
      needsCostRecalculation = true
    } else if (!effectiveLinkedProductId) {
      // rawMaterialId is being set to null - clear cost (si queda ligado a un platillo, el costo es el del platillo)
      updateData.cost = null
    }
    updateData.rawMaterial = data.rawMaterialId ? { connect: { id: data.rawMaterialId } } : { disconnect: true }
  }
  if (data.quantityPerUnit !== undefined) {
    updateData.quantityPerUnit = data.quantityPerUnit
    if (data.quantityPerUnit !== null) needsCostRecalculation = true
    else updateData.cost = null // sin cantidad no hay costo: no se deja el viejo ni se calcula con la cantidad anterior
  }
  if (data.unit !== undefined) {
    updateData.unit = data.unit
    needsCostRecalculation = true // la misma cantidad en otra unidad cuesta otra cosa
  }
  // null = el extra se quedó sin inventario. El modo es columna obligatoria (default ADDITION): se deja como está.
  if (data.inventoryMode != null) updateData.inventoryMode = data.inventoryMode

  // ✅ AUTO-CALCULATE COST: avgCostPerUnit × quantityPerUnit (en la unidad del insumo)
  if (needsCostRecalculation) {
    // Get raw material data if we don't have it yet (quantityPerUnit or unit changed but rawMaterialId didn't). El que QUEDA: si esta
    // petición lo quita, no se calcula con el anterior.
    if (!rawMaterialForCost && effectiveRawMaterialId) {
      rawMaterialForCost = await prisma.rawMaterial.findUnique({
        where: { id: effectiveRawMaterialId },
        select: { name: true, avgCostPerUnit: true, unit: true },
      })
    }

    // Calculate cost if we have both raw material and quantity
    // null = la cantidad se borró en esta misma petición: NO cae a la guardada.
    const effectiveQuantity = data.quantityPerUnit === undefined ? existing.quantityPerUnit : data.quantityPerUnit
    const effectiveUnit = data.unit === undefined ? existing.unit : data.unit
    // Sólo si esta petición cambia la unidad o el insumo: el panel y la tablet reenvían todo, y a un extra viejo mal ligado se le tiene que
    // poder cambiar el nombre o el precio.
    if (rawMaterialForCost && (effectiveUnit !== existing.unit || effectiveRawMaterialId !== existing.rawMaterialId)) {
      assertUnidadDelExtraSeConvierte(data.name ?? existing.name, effectiveUnit, rawMaterialForCost)
    }
    // Con insumo, el costo es el que sale hoy, también si es ninguno: dejar el viejo sería el de otra cantidad u otra unidad.
    if (rawMaterialForCost) updateData.cost = modifierCost(rawMaterialForCost, effectiveQuantity, effectiveUnit)
  }

  // Codex r3 #3: con un platillo ligado (y sin insumo), el costo del extra ES el del platillo. El DASHBOARD manda
  // `quantityPerUnit: null` para limpiar el ingrediente, y eso no puede borrar ese costo.
  if (effectiveLinkedProductId && !effectiveRawMaterialId) {
    if (linkedProduct) updateData.cost = linkedProduct.cost
    else delete updateData.cost
  }
  assertCostoDelExtraCabe(updateData.cost)

  // hz:5fad4f26:D8: apagar la opción o bajarle el tope de veces puede dejar el mínimo del grupo fuera del alcance de la caja.
  const tocaElMinimo = data.active !== undefined || data.maxQuantity !== undefined
  // hz:5fad4f26:D10 (Codex r2 #2 y r3 #2): la conversión de una cuenta demo borra el platillo de ejemplo y luego toma el grupo; esta
  // edición toma el grupo y luego liga el platillo. Si se cruzan, Postgres aborta una (40P01) y aquí se repite sola, sin esperar detrás
  // de la conversión. Dentro de la transacción el platillo a ligar se vuelve a buscar: la conversión pudo borrarlo.
  const updatedModifier = await withDeadlockRetry(
    async tx => {
      if (tocaElMinimo) {
        await revisarMinimoBajoCandado(tx, modifierGroupId, antes => ({
          grupo: antes.grupo,
          opciones: antes.opciones.map(o =>
            o.id === modifierId
              ? { active: data.active ?? o.active, maxQuantity: data.maxQuantity !== undefined ? data.maxQuantity : o.maxQuantity }
              : o,
          ),
        }))
      }
      // Ya con el grupo: en el reintento, la conversión que lo tenía ya terminó, y si borró el platillo esta lectura lo ve.
      if (
        linkedProduct &&
        !(await tx.product.findFirst({ where: { id: linkedProduct.id, venueId, deletedAt: null }, select: { id: true } }))
      ) {
        throw new NotFoundError('Ese producto no existe en este negocio.', 'MODIFIER_LINK_PRODUCT_NOT_FOUND')
      }
      return tx.modifier.update({
        where: { id: modifierId },
        data: updateData,
        include: {
          rawMaterial: {
            select: { id: true, name: true, unit: true, currentStock: true },
          },
          linkedProduct: { select: LINKED_PRODUCT_SELECT },
        },
      })
    },
    { etiqueta: 'updateModifier' },
  )

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MODIFIER_UPDATED',
    entity: 'Modifier',
    entityId: updatedModifier.id,
    data: {
      name: updatedModifier.name,
      ...(data.sku !== undefined && data.sku !== existing.sku ? { sku: { from: existing.sku, to: data.sku } } : {}),
      ...(data.linkedProductId !== undefined && data.linkedProductId !== existing.linkedProductId
        ? { linkedProduct: { from: existing.linkedProductId, to: data.linkedProductId } }
        : {}),
    },
  })

  return updatedModifier
}

export async function deleteModifier(venueId: string, modifierGroupId: string, modifierId: string): Promise<void> {
  const group = await prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, venueId, active: true } })
  if (!group) {
    throw new NotFoundError(`Modifier group with ID ${modifierGroupId} not found in venue ${venueId}.`)
  }

  const existing = await prisma.modifier.findFirst({ where: { id: modifierId, groupId: modifierGroupId } })
  if (!existing) {
    throw new NotFoundError(`Modifier with ID ${modifierId} not found in group ${modifierGroupId}.`)
  }

  // D17 (founder, 9-nov, A): se ARCHIVA, como el grupo (D16). Borrarlo le quitaba el extra a una liga ya enviada (CASCADE), al reporte
  // (SET NULL) y a su historial de precios, y rechazaba la venta sin red que lo traía. Las lecturas de administración no cambian a
  // propósito: el apagado se ve y se vuelve a prender (el ANDROID viejo, con su interruptor «Activo» desde la lista).
  // hz:5fad4f26:D8: quitar la opción no puede dejar el mínimo del grupo fuera del alcance de la caja.
  // hz:5fad4f26:D10 (Codex r3 #2): un cruce con la conversión de una cuenta demo (40P01) se repite solo (ver `updateModifier`).
  await withDeadlockRetry(
    async tx => {
      await revisarMinimoBajoCandado(tx, modifierGroupId, antes => ({
        grupo: antes.grupo,
        opciones: antes.opciones.map(o => (o.id === modifierId ? { ...o, active: false } : o)),
      }))
      await tx.modifier.update({ where: { id: modifierId }, data: { active: false } })
    },
    { etiqueta: 'deleteModifier' },
  )

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'MODIFIER_DELETED',
    entity: 'Modifier',
    entityId: existing.id,
    data: { name: existing.name },
  })
}

export async function assignModifierGroupToProduct(
  venueId: string,
  productId: string,
  data: AssignModifierGroupToProductDto,
): Promise<ProductModifierGroup> {
  return prisma.$transaction(async tx => {
    // Verify product belongs to venue and is not a variant (its extras belong to the parent)
    await assertLooseProductForModifiers(tx, venueId, productId, `Product with ID ${productId} not found in venue ${venueId}.`)

    // Verify group belongs to venue
    const group = await tx.modifierGroup.findFirst({ where: { id: data.modifierGroupId, venueId, active: true } })
    if (!group) {
      throw new NotFoundError(`Modifier group with ID ${data.modifierGroupId} not found in venue ${venueId}.`)
    }

    // Check if assignment exists
    const existing = await tx.productModifierGroup.findUnique({
      where: { productId_groupId: { productId, groupId: data.modifierGroupId } },
    })
    if (existing) {
      throw new BadRequestError(`Modifier group ${data.modifierGroupId} is already assigned to product ${productId}.`)
    }
    // hz:5fad4f26:D10 (Codex r1 #2): un grupo heredado que la caja ya no puede cumplir se puede renombrar, pero no ligarlo a OTRO
    // producto: quedaría sin vender. Bajo el candado del grupo, en esta transacción.
    await exigirGrupoVendible(tx, data.modifierGroupId)

    // hz:960ee149:D1: sin orden, el grupo va al final (antes quedaba en 0 y empataba con el primero).
    // ponytail: dos asignaciones simultáneas al mismo producto pueden empatar; candado del producto si llega a importar.
    let displayOrder = data.displayOrder
    if (displayOrder === undefined) {
      const ultima = await tx.productModifierGroup.findFirst({
        where: { productId },
        orderBy: { displayOrder: 'desc' },
        select: { displayOrder: true },
      })
      // El tope del Int de Postgres: con el último ya en el tope, empata ahí en vez de fallar al guardar.
      displayOrder = ultima ? Math.min(ultima.displayOrder + 1, 2_147_483_647) : 0
    }

    return tx.productModifierGroup.create({
      data: {
        product: { connect: { id: productId } },
        group: { connect: { id: data.modifierGroupId } },
        displayOrder,
      },
    })
  })
}

export async function removeModifierGroupFromProduct(venueId: string, productId: string, modifierGroupId: string): Promise<void> {
  await prisma.$transaction(async tx => {
    // Verify product belongs to venue and is not a variant (its extras belong to the parent)
    await assertLooseProductForModifiers(tx, venueId, productId, `Product with ID ${productId} not found in venue ${venueId}.`)

    const assignment = await tx.productModifierGroup.findUnique({
      where: { productId_groupId: { productId, groupId: modifierGroupId } },
    })
    if (!assignment) {
      throw new NotFoundError(`Modifier group ${modifierGroupId} is not assigned to product ${productId}.`)
    }

    await tx.productModifierGroup.delete({
      where: { productId_groupId: { productId, groupId: modifierGroupId } },
    })
  })
}

export async function reorderProducts(venueId: string, reorderData: ReorderProductsDto): Promise<Prisma.BatchPayload[]> {
  const transactions = reorderData.map(item =>
    prisma.product.updateMany({
      where: { id: item.id, venueId }, // Ensure product belongs to the venue
      data: { displayOrder: item.displayOrder },
    }),
  )

  return prisma.$transaction(transactions)
}

export interface ImportMenuData {
  mode: 'merge' | 'replace'
  // hz:2cf27d4c:D2: los cambios de precio de modificadores que la persona ya aceptó. Presente (aunque vacío) ⇒ sabe contestar la pregunta.
  modifierPricesSeen?: string
  categories: {
    name: string
    slug: string
    products: {
      name: string
      sku: string
      // Additive (Shopify importer). Absent ⇒ the column is not touched, on create or update: today's imports never
      // brought them. `gtin` is unique per venue — the caller must not send one another product of the venue already has.
      gtin?: string
      imageUrl?: string
      // Marca (hz:5fad4f26:D18). Ausente o vacía ⇒ la columna no se toca, al crear ni al actualizar.
      brand?: string
      // Additive (Shopify importer): asks for «por cantidad» exactly like `trackInventory: true` below, under the SAME rules
      // (a type without stock rejects the file; a product on a recipe, or one turned off keeping its Inventory row, is kept
      // as it is and counted). The difference: it also sets this unit, and only creates the Inventory row in 0 when there is
      // none — it never touches an existing row's stock or minimum (the sheet's `trackInventory` writes `minStock`).
      inventoryByQuantity?: { unit: Unit }
      price: number
      cost?: number
      description?: string
      // Square-aligned types (new) + Legacy types (backwards compatibility)
      type?:
        | 'REGULAR'
        | 'FOOD_AND_BEV'
        | 'APPOINTMENTS_SERVICE'
        | 'CLASS'
        | 'EVENT'
        | 'DIGITAL'
        | 'DONATION'
        | 'FOOD'
        | 'BEVERAGE'
        | 'ALCOHOL'
        | 'RETAIL'
        | 'SERVICE'
        | 'OTHER'
      // Minutos del servicio con cita. OPCIONAL a propósito: hay locales que no
      // quieren fijar tiempos y el motor de reservas cae al `defaultDurationMin`
      // del venue. Ausente ≠ null: si no viene, el update NO toca la columna.
      duration?: number | null
      tags?: string[]
      allergens?: string[]
      trackInventory?: boolean
      unit?: string
      currentStock?: number
      minStock?: number
      modifierGroups?: {
        name: string
        required: boolean
        allowMultiple: boolean
        minSelections: number
        maxSelections: number | null
        // Que la misma opción se pueda repetir, y hasta cuántas veces cada una (null = sin tope). Ausentes = no se tocan (hz:e8fc64b1:D9).
        allowRepeat?: boolean
        modifiers: {
          name: string
          price: number
          maxQuantity?: number | null
          durationMin?: number // minutos que suma a la cita. Ausente = no se toca (hz:15ec4b14:D16)
        }[]
      }[]
      // Variantes (bloque 5, V8): con PRODUCT_VARIANTS, la fila es una talla de esta familia (MANUAL). `key` = identidad entre
      // archivos (el Handle del archivo de Shopify); sin `key`, se empareja por nombre. Todo opcional a propósito: una familia
      // incompleta se rechaza por fila (nunca entra suelta) y se reporta en `filasDeFamiliaRechazadas`. Sin la función se ignora.
      family?: {
        key?: string
        name?: string
        options?: Array<{ name?: string; value?: string }>
      }
    }[]
  }[]
}

/** The row asks for «por cantidad»: the dashboard sheet's `trackInventory`, or the Shopify loader's `inventoryByQuantity`. */
function asksForQuantity(product: ImportMenuData['categories'][number]['products'][number]): boolean {
  return product.trackInventory === true || Boolean(product.inventoryByQuantity)
}

type FilaImport = ImportMenuData['categories'][number]['products'][number]

/** Una pestaña vieja del panel manda `['']` cuando la celda trae sólo espacios: es una celda vacía, no una orden de borrar. `[]` sí borra. */
const listaConValores = (lista?: string[]) => (lista?.length && !lista.some(v => v.trim()) ? undefined : lista)

/** Lo de la TALLA que escribe la fila, igual en un re-import que en una talla recién creada (bloque 5, Codex r4 H6): precio, costo,
 *  etiquetas, alérgenos, duración, código y unidad. Nunca un campo del padre de una talla agrupada: ésos los agrega quien llama, y
 *  sólo para un producto suelto. Pura: cada escritor hace su `update` detrás de su cerco del catálogo. */
function camposDeTalla(productData: FilaImport, ctx: { porCantidad: boolean; displayOrder: number }): Prisma.ProductUncheckedUpdateInput {
  // A blank gtin is absent: '' would collide on @@unique([venueId, gtin]) with the next blank one.
  const gtin = productData.gtin?.trim()
  return {
    price: productData.price,
    displayOrder: ctx.displayOrder,
    // Sin valor (undefined) la columna no se toca: el archivo básico no trae costo, etiquetas ni alérgenos, y re-importar precios los
    // borraba (hz:274c81db:D1).
    cost: productData.cost,
    tags: listaConValores(productData.tags),
    allergens: listaConValores(productData.allergens),
    // Ausente ≠ null: re-importar precios no puede borrar la duración
    // ya configurada y desconfigurar la agenda del local.
    ...(productData.duration !== undefined ? { duration: productData.duration } : {}),
    // Sin `trackInventory` (undefined) la columna no se toca: re-importar no apaga lo que ya se contaba.
    trackInventory: ctx.porCantidad ? true : undefined,
    inventoryMethod: ctx.porCantidad ? 'QUANTITY' : undefined,
    ...(gtin ? { gtin } : {}),
    // Marca (hz:5fad4f26:D18): ya resuelta por `marcasDeLaImportacion`; sin ella, la columna no se toca.
    ...(productData.brand ? { brand: productData.brand } : {}),
    // The unit only goes with «por cantidad» (same guards as the row's `porCantidad`).
    ...(ctx.porCantidad && productData.inventoryByQuantity ? { unit: productData.inventoryByQuantity.unit } : {}),
    // Codex C5-2: the file adopts it (same id) ⇒ the owner's, no longer demo: converting the venue must not delete it.
    isDemo: false,
  }
}

/**
 * Las tallas recién creadas por el import quedan igual que si las hubiera actualizado un re-import: `camposDeTalla` + el inventario
 * de su fila (mínimo, saldo de apertura con su movimiento, unidad). Detrás del cerco del catálogo (crear tallas = CREATE).
 */
async function aplicarCamposDeTalla(
  tx: Prisma.TransactionClient,
  tallas: Array<{ productId: string; fila: FilaImport; displayOrder: number }>,
  ctx: { venueId: string; actor: CatalogActor },
): Promise<void> {
  await assertLegacyCatalogGovernanceForVenue(tx, { venueId: ctx.venueId, operation: 'CREATE', willBeVendable: true, actor: ctx.actor })
  for (const t of tallas) {
    const porCantidad = asksForQuantity(t.fila) // una talla nueva no tiene receta ni fila apagada
    const product = await tx.product.update({
      where: { id: t.productId },
      data: camposDeTalla(t.fila, { porCantidad, displayOrder: t.displayOrder }),
    })
    await inventarioDeLaFila(tx, product, t.fila, porCantidad, ctx.venueId)
  }
}

/** El inventario que pide la fila (`trackInventory` con su mínimo y saldo de apertura, o `inventoryByQuantity`). */
async function inventarioDeLaFila(
  tx: Prisma.TransactionClient,
  product: Parameters<typeof ensureQuantityInventoryRow>[1],
  productData: FilaImport,
  porCantidad: boolean,
  venueId: string,
): Promise<void> {
  // Handle inventory tracking if specified
  if (productData.trackInventory) {
    const existingInventory = await tx.inventory.findFirst({
      where: { productId: product.id },
    })
    const saldoInicial = productData.currentStock || 0
    // Fila que recibe el saldo de apertura (y su movimiento), si alguna.
    let aperturaEn: string | null = null

    if (existingInventory) {
      // 🔴 El re-import NUNCA toca `currentStock` de un inventario existente
      // (auditoría 2026-08-12): antes escribía `currentStock || 0`, así que un
      // re-import de catálogo sin ese campo BORRABA el stock de todo el venue,
      // sin InventoryMovement ni bitácora. El saldo solo se mueve por ventas,
      // conteos, recepciones y ajustes — caminos que sí dejan rastro.
      // `minimumStock` sí se actualiza: es configuración, no saldo.
      await tx.inventory.update({
        where: { id: existingInventory.id },
        data: {
          minimumStock: productData.minStock || 0,
          ...(existingInventory.isDemo ? { isDemo: false } : {}), // Codex C5-2: adopted with its product
        },
      })
      // Salvo la APERTURA PENDIENTE: la fila en 0 y sin kardex que deja
      // `ensureQuantityInventoryRow` al activar «por cantidad» antes de importar.
      // Ahí el saldo del archivo ES el inicial. La condición va en el propio UPDATE:
      // una venta que llegue entre la lectura y aquí ya dejó historia y no se pisa.
      if (saldoInicial !== 0) {
        const { count } = await tx.inventory.updateMany({
          where: { id: existingInventory.id, currentStock: 0, movements: { none: {} } },
          data: { currentStock: saldoInicial },
        })
        if (count > 0) aperturaEn = existingInventory.id
      }
    } else {
      // Create new inventory entry
      const nuevoInventario = await tx.inventory.create({
        data: {
          productId: product.id,
          venueId,
          currentStock: saldoInicial,
          minimumStock: productData.minStock || 0,
        },
      })
      if (saldoInicial !== 0) aperturaEn = nuevoInventario.id
    }

    // 🔴 El saldo de apertura deja movimiento (audit Codex xhigh
    // 2026-08-14): un inventario que nace con saldo pero sin kardex
    // hace imposible la reconciliación `saldo == apertura + Σ deltas`
    // desde el día uno. Sin saldo inicial no se inventa un movimiento
    // de cero — sería ruido.
    if (aperturaEn) {
      await tx.inventoryMovement.create({
        data: {
          inventoryId: aperturaEn,
          type: 'ADJUSTMENT',
          quantity: saldoInicial,
          previousStock: 0,
          newStock: saldoInicial,
          reason: 'Saldo inicial (importación de menú)',
        },
      })
    }
  }

  // Shopify loader, counted by piece ⇒ it must have its Inventory row (born in 0, no kardex; an existing one is never
  // touched). A product kept on its recipe or kept off gets nothing (`porCantidad` is false).
  if (porCantidad && productData.inventoryByQuantity) await ensureQuantityInventoryRow(tx, product)
}

// ── Variantes, bloque 5 (spec §0 V8, B10): el import arma familias ──

/** Una fila rechazada, con su motivo (el servicio las devuelve todas; el controlador HTTP recorta a 50). */
export interface FilaDeFamiliaRechazada {
  sku: string
  name: string
  motivo: string
}
interface FilaDeFamilia {
  p: FilaImport
  catIndex: number
  prodIndex: number
  optionNames: string[]
  values: string[]
}
interface FamiliaDelArchivo {
  key: string | null
  name: string
  filas: FilaDeFamilia[]
}
interface PlanDeFamilia {
  /** La familia MANUAL viva a la que se suman las tallas; null = se crea. */
  groupId: string | null
  /** Su contexto real (sin los valores que faltan); null si se rechazó entera antes de leerla. */
  ctx: GroupContext | null
  buenas: FilaDeFamilia[]
  malas: Array<{ fila: FilaDeFamilia; motivo: string }>
}

const claveFamilia = (s: string) => s.trim().toLocaleLowerCase('es-MX')
const juegoDeOpciones = (nombres: string[]) => nombres.map(claveFamilia).join('\u0000')
const EXTRAS_EN_FAMILIA = 'Los extras de una familia se ponen en el panel'
const FAMILIA_CON_CATALOGO_MAESTRO = 'Este negocio usa el catálogo maestro; las variantes no están disponibles aquí.'
const rechazoDe = (p: FilaImport, motivo: string): FilaDeFamiliaRechazada => ({ sku: p.sku, name: p.name, motivo })

/** El motivo (texto del error de negocio) o null si la regla pasa. */
async function motivoDe(regla: () => unknown): Promise<string | null> {
  try {
    await regla()
    return null
  } catch (e) {
    if (e instanceof AppError) return e.message
    throw e
  }
}

/** La familia de la fila con los límites del motor y del panel (nombre 1..120, 1..3 opciones, opción y valor 1..40, los de
 *  `productGroup.schema.ts`: nada importado queda sin poderse editar), o el motivo por el que la fila se rechaza ENTERA (exista o
 *  no su SKU; Codex r4 H3). Una fila de familia con extras también. */
function leerFamiliaDeFila(
  p: FilaImport,
): (Omit<FilaDeFamilia, 'p' | 'catIndex' | 'prodIndex'> & { key: string | null; name: string }) | string {
  if (p.modifierGroups?.length) return EXTRAS_EN_FAMILIA
  const name = p.family?.name?.trim() ?? ''
  if (!name) return 'La familia necesita un nombre.'
  if ([...name].length > 120) return 'El nombre de la familia puede tener hasta 120 caracteres.'
  const opciones = p.family?.options ?? []
  if (!opciones.length || opciones.length > MAX_OPTIONS) return 'La familia necesita de 1 a 3 opciones (por ejemplo Talla).'
  const optionNames: string[] = []
  const values: string[] = []
  for (const o of opciones) {
    const opcion = o.name?.trim() ?? ''
    if (!opcion) return 'El nombre de una opción está vacío.'
    if ([...opcion].length > 40) return `El nombre de la opción «${opcion}» puede tener hasta 40 caracteres.`
    if (optionNames.some(x => claveFamilia(x) === claveFamilia(opcion))) return `La opción «${opcion}» está repetida.`
    const valor = o.value?.trim() ?? ''
    if (!valor) return `Falta el valor de «${opcion}».`
    if ([...valor].length > 40) return `El valor «${valor}» de ${opcion} puede tener hasta 40 caracteres.`
    optionNames.push(opcion)
    values.push(valor)
  }
  return { key: p.family?.key?.trim() || null, name, optionNames, values }
}

const filaDeVariante = (f: FilaDeFamilia): VariantRowInput => ({
  values: f.values,
  price: f.p.price,
  cost: f.p.cost ?? null,
  sku: f.p.sku,
  gtin: f.p.gtin?.trim() || null,
  // Inventario POR FILA: S sin inventario y M con inventario en la misma familia (una talla nueva no tiene receta ni fila apagada).
  trackInventory: asksForQuantity(f.p),
})

/**
 * Lo que se haría con una familia del archivo contra la base de AHORA, sin escribir nada (salvo `lockGroup` de la que ya existe):
 * qué filas entran y por qué se rechaza cada una de las otras. Se corre ANTES de la limpieza de «reemplazar» y otra vez justo antes
 * de escribir (lo que el propio import escribió en medio, como un código o un SKU de una fila suelta, también cuenta).
 */
async function planearFamilia(
  tx: Prisma.TransactionClient,
  venueId: string,
  fam: FamiliaDelArchivo,
  createdById: string | null,
): Promise<PlanDeFamilia> {
  const malas: PlanDeFamilia['malas'] = []
  const opciones = juegoDeOpciones(fam.filas[0].optionNames)
  let buenas: FilaDeFamilia[] = []
  for (const fila of fam.filas) {
    const motivo =
      juegoDeOpciones(fila.optionNames) !== opciones
        ? 'Las filas de una familia llevan las mismas opciones, en el mismo orden.'
        : await motivoDe(() => assertAllowedGroupType((fila.p.type ?? 'FOOD') as ProductType))
    if (motivo) malas.push({ fila, motivo })
    else buenas.push(fila)
  }
  const todas = (motivo: string, groupId: string | null = null, ctx: GroupContext | null = null): PlanDeFamilia => ({
    groupId,
    ctx,
    buenas: [],
    malas: [...malas, ...buenas.map(fila => ({ fila, motivo }))],
  })
  if (!buenas.length) return todas('')
  if (await motivoDe(() => assertNoMasterCatalog(tx, venueId))) return todas(FAMILIA_CON_CATALOGO_MAESTRO)

  // Identidad entre archivos (Codex r4 H5): con `key`, SÓLO la MANUAL viva con ese identificador; sin `key`, por nombre.
  let existente: { id: string } | null
  if (fam.key) {
    existente = await tx.productGroup.findFirst({
      where: { venueId, source: ProductGroupSource.MANUAL, externalId: fam.key, deletedAt: null },
      select: { id: true },
    })
    const homonima = existente ? null : await manualGroupByName(tx, venueId, fam.name)
    if (homonima) return todas(`Ya existe otra familia «${homonima.name}»: renómbrala o usa el mismo identificador`)
  } else existente = await manualGroupByName(tx, venueId, fam.name)

  let ctx: GroupContext
  if (existente) {
    await lockGroup(tx, venueId, existente.id)
    const g = await loadGroupForWrite(tx, existente.id)
    ctx = groupContextOf(g, { trackInventory: false, createdById })
    if (juegoDeOpciones(ctx.options.map(o => o.name)) !== opciones) return todas('La familia ya existe con otras opciones', g.id, ctx)
    // El mismo texto que addVariants: nadie nace con un IVA que ya no se ofrece.
    if (!TRATAMIENTOS_OFRECIDOS_V1.includes(g.ivaTratamiento))
      return todas(
        `Esta familia tiene IVA «${ETIQUETA_DE_IVA[g.ivaTratamiento]}», que ya no se ofrece; cámbialo a 16 %, tasa 0 % o exento antes de agregar variantes.`,
        g.id,
        ctx,
      )
  } else {
    const ocupada = await familyIdentityConflict(tx, venueId, { source: ProductGroupSource.MANUAL, name: fam.name, externalId: fam.key })
    if (ocupada) return todas(ocupada)
    ctx = {
      venueId,
      groupId: '', // todavía no existe: las revisiones contra la base no encuentran combinaciones suyas
      parentName: fam.name,
      description: null,
      imageUrl: null,
      categoryId: '',
      type: ProductType.REGULAR,
      printStationId: null,
      satProductKey: null,
      satUnitKey: null,
      iva: {},
      modifierGroupIds: [],
      trackInventory: false,
      createdById,
      options: fam.filas[0].optionNames.map((name, position) => ({ id: `nueva-${position}`, name, position, values: [] })),
    }
  }

  // Se valida contra un contexto EN MEMORIA que ya trae los valores por agregar (validateVariantRow exige que existan); nada se
  // escribe antes. Una fila rechazada no le deja su valor a la familia.
  const conValores: GroupContext = {
    ...ctx,
    options: ctx.options.map((o, k) => {
      const values = [...o.values]
      for (const f of buenas)
        if (!values.some(v => claveFamilia(v.value) === claveFamilia(f.values[k])))
          values.push({ id: `por-agregar-${k}-${values.length}`, value: f.values[k], position: values.length })
      return { ...o, values }
    }),
  }
  const motivos = await checkVariantRowsAgainstDb(tx, conValores, buenas.map(filaDeVariante))
  buenas = buenas.filter((fila, i) => {
    if (motivos[i]) malas.push({ fila, motivo: motivos[i]! })
    return !motivos[i]
  })
  if (!buenas.length) return { groupId: existente?.id ?? null, ctx, buenas, malas }
  const sinCupo = optionValuesCapacity(
    ctx,
    ctx.options.map((_, k) => buenas.map(f => f.values[k])),
  )
  if (sinCupo) return todas(sinCupo, existente?.id ?? null, ctx)
  const vivas = existente ? await tx.product.count({ where: { productGroupId: existente.id, deletedAt: null } }) : 0
  if (vivas + buenas.length > MAX_VARIANTS_PER_GROUP)
    return todas(`Un producto puede tener hasta ${MAX_VARIANTS_PER_GROUP} variantes.`, existente?.id ?? null, ctx)
  return { groupId: existente?.id ?? null, ctx, buenas, malas }
}

/**
 * Escribe un plan ya revisado: crea la familia MANUAL (categoría, tipo, foto y descripción de su primera fila buena; IVA por
 * defecto; `externalId = key`) o le agrega los valores que faltan, crea las tallas (`createVariantRows`) y a cada una le aplica lo
 * demás de su fila (`aplicarCamposDeTalla`), así queda igual que si la hubiera actualizado un re-import.
 */
async function escribirFamilia(
  tx: Prisma.TransactionClient,
  venueId: string,
  fam: FamiliaDelArchivo,
  plan: PlanDeFamilia,
  categoriaDe: string[],
  actor: CatalogActor,
): Promise<{ groupId: string; nueva: boolean; ids: string[] }> {
  const createdById = actor.type === 'HUMAN' ? actor.staffId : null
  const primera = plan.buenas[0]
  let ctx: GroupContext
  let groupId = plan.groupId
  if (!groupId) {
    ;({ groupId } = await createGroupTx(tx, venueId, {
      name: fam.name,
      categoryId: categoriaDe[primera.catIndex],
      type: (primera.p.type ?? 'FOOD') as ProductType,
      imageUrl: primera.p.imageUrl ?? null,
      description: primera.p.description || null,
      ivaTratamiento: IvaTratamiento.IVA_16,
      source: ProductGroupSource.MANUAL,
      externalId: fam.key,
      options: plan.ctx!.options.map((o, k) => ({
        name: o.name,
        values: [...new Map(plan.buenas.map(f => [claveFamilia(f.values[k]), f.values[k]])).values()],
      })),
    }))
    ctx = await loadGroupContextTx(tx, groupId, { trackInventory: false, createdById })
  } else {
    ctx = plan.ctx!
    for (const f of plan.buenas) ctx = await ensureOptionValuesTx(tx, ctx, f.values)
  }
  // Foto propia sólo si es otra que la de la familia (la primera fila le dio la suya).
  const filas = plan.buenas.map(f => ({
    ...filaDeVariante(f),
    variantImageUrl: f.p.imageUrl && f.p.imageUrl !== ctx.imageUrl ? f.p.imageUrl : null,
  }))
  const ids = await createVariantRows(tx, ctx, filas, 0, actor)
  await aplicarCamposDeTalla(
    tx,
    plan.buenas.map((f, i) => ({ productId: ids[i], fila: f.p, displayOrder: f.prodIndex })),
    { venueId, actor },
  )
  if (actor.type === 'SERVICE')
    for (const productId of ids) await writeLegacyServiceProductCreationAuditForVenue(tx, { venueId, productId, actor })
  return { groupId, nueva: !plan.groupId, ids }
}

/** «Reemplazar» borra: con alguna fila de familia mala no se reemplaza NADA (Codex r5 R5-2; la transacción entera se deshace). */
const filasMalasEnReemplazo = (rechazadas: FilaDeFamiliaRechazada[]) =>
  new AppError(
    'Algunas filas de familia no se pueden importar; corrígelas y vuelve a intentar. El menú no se reemplazó.',
    400,
    true,
    'MENU_IMPORT_FAMILY_ROWS_REJECTED',
    { filasDeFamiliaRechazadas: { total: rechazadas.length, ejemplos: rechazadas } },
  )

/** Una opción de un grupo del archivo, como estaba al apartarla; `nombre`, sin espacios a los lados. */
type OpcionGuardada = {
  id: string
  groupId: string
  nombre: string
  name: string
  price: Prisma.Decimal
  durationMin: number | null
  active: boolean
  isDemo: boolean
}
/** Lo que el archivo pide de una opción en un grupo, juntando todas sus filas; `veces`: las de la fila que más trae. */
type OpcionPedida = {
  groupId: string
  grupo: string
  name: string
  precio: number
  maxQuantity?: number | null
  durationMin?: number
  donde: string
  veces: number
}

const hastaCuantas = (tope?: number | null) =>
  tope ? `hasta ${tope} ${tope === 1 ? 'vez' : 'veces'}` : tope === null ? 'sin tope' : 'sin decir cuántas veces'

const cuantosMinutos = (minutos?: number) =>
  minutos === undefined ? 'no dice cuántos minutos' : `suma ${minutos} ${minutos === 1 ? 'minuto' : 'minutos'}`

/** Lo que «combinar» le cambiaría de precio a un modificador que ya existe (hz:2cf27d4c:D2). */
type PrecioPorConfirmar = { id: string; grupo: string; extra: string; precio: number; precioDelArchivo: number; productos: number }

const modificadoresRechazados = (motivos: Set<string>) => {
  const todos = [...motivos]
  return new AppError(`${todos[0]}. No se importó nada.`, 400, true, 'MENU_IMPORT_MODIFIERS_REJECTED', {
    modificadoresRechazados: { total: todos.length, ejemplos: todos.slice(0, 50) },
  })
}

/** Todo lo que `String.trim()` del panel quita al leer el archivo: un nombre guardado con un espacio de más es el mismo (hz:2cf27d4c:D2). */
const ESPACIOS =
  ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

/**
 * hz:2cf27d4c:D2 (dirección del 29-dic): a qué grupo va cada «producto + nombre de grupo» del archivo. El archivo los nombra, y un negocio puede
 * tener dos iguales. Se decide UNA vez, antes de escribir nada y con los grupos apartados: lo que la importación va guardando no mueve la
 * decisión, así que no importa el orden de las filas. Va el que el producto ya usa (de dos iguales, el único con opciones: el vacío no sale en
 * el archivo); si no usa ninguno, el único prendido; si no hay, en «reemplazar» vuelve el último archivado (D16) y si tampoco, se crea. Si no se
 * puede saber, no se adivina: `noSeSabe`. `usaba`: los que cada producto ya tenía, por SKU. `guardadas`: las opciones de esos grupos, por grupo y
 * nombre; se leen aquí, ya apartadas, y tampoco se vuelven a mirar (dirección de la r8).
 */
async function gruposDelArchivo(
  tx: Prisma.TransactionClient,
  venueId: string,
  mode: ImportMenuData['mode'],
  filas: FilaImport[],
  noSeSabe: (nombre: string, cuantos: number, fila: FilaImport) => void,
) {
  const destino = new Map<string, string>()
  const usaba = new Map<string, Set<string>>()
  const guardadas = new Map<string, OpcionGuardada[]>()
  const skus = filas.map(f => f.sku)
  const nombres = [...new Set(filas.flatMap(f => (f.modifierGroups ?? []).map(g => g.name.trim())))]
  if (!nombres.length) return { destino, usaba, guardadas }
  // En el orden del id y antes que sus opciones, como quien los edita: así se esperan en vez de trabarse. No detiene una venta (FOR KEY SHARE).
  const grupos = await tx.$queryRaw<Array<{ id: string; nombre: string; active: boolean; updatedAt: Date }>>`
    SELECT "id", btrim("name", ${ESPACIOS}) AS "nombre", "active", "updatedAt" FROM "ModifierGroup"
    WHERE "venueId" = ${venueId} AND btrim("name", ${ESPACIOS}) = ANY(${nombres}) AND ("active" OR ${mode === 'replace'})
    ORDER BY "id" FOR NO KEY UPDATE`
  // Y sus opciones: desde aquí nadie les cambia el nombre ni el precio hasta terminar (Codex r6 #5 y r7 #3). D17: «combinar» ignora las
  // archivadas (quitar ya no las destruye) y crea otra con el precio del archivo; «reemplazar» sí las reusa.
  const opciones = await tx.$queryRaw<OpcionGuardada[]>`
    SELECT "id", "groupId", btrim("name", ${ESPACIOS}) AS "nombre", "name", "price", "durationMin", "active", "isDemo" FROM "Modifier"
    WHERE "groupId" = ANY(${grupos.map(g => g.id)}) AND ("active" OR ${mode === 'replace'})
    ORDER BY "id" FOR NO KEY UPDATE`
  for (const o of opciones) {
    const clave = JSON.stringify([o.groupId, o.nombre])
    guardadas.set(clave, [...(guardadas.get(clave) ?? []), o])
  }
  const conOpciones = new Set(opciones.filter(o => o.active).map(o => o.groupId))
  const porNombre = new Map<string, typeof grupos>()
  for (const g of grupos) porNombre.set(g.nombre, [...(porNombre.get(g.nombre) ?? []), g])
  const vinculos = await tx.productModifierGroup.findMany({
    where: { product: { venueId, sku: { in: skus } }, groupId: { in: grupos.map(g => g.id) } },
    select: { groupId: true, product: { select: { sku: true } } },
    take: skus.length * grupos.length, // un vínculo por producto y grupo: no puede haber más
  })
  for (const { groupId, product } of vinculos) usaba.set(product.sku, (usaba.get(product.sku) ?? new Set()).add(groupId))

  for (const fila of filas)
    for (const nombre of new Set((fila.modifierGroups ?? []).map(g => g.name.trim()))) {
      const iguales = porNombre.get(nombre) ?? []
      const vivos = iguales.filter(g => g.active)
      const suyos = vivos.filter(g => usaba.get(fila.sku)?.has(g.id))
      const entre = suyos.length > 1 ? suyos.filter(g => conOpciones.has(g.id)) : suyos.length ? suyos : vivos
      if (vivos.length && entre.length !== 1) {
        noSeSabe(nombre, vivos.length, fila)
        continue
      }
      const elegido =
        entre[0] ?? iguales.reduce<(typeof iguales)[number] | undefined>((a, b) => (a && a.updatedAt >= b.updatedAt ? a : b), undefined)
      if (elegido) destino.set(JSON.stringify([fila.sku, nombre]), elegido.id)
    }
  return { destino, usaba, guardadas }
}

const GOVERNANCE_DIAGNOSTIC_ROWS_MAX = 100
const GOVERNANCE_DIAGNOSTIC_SKU_SCALARS_MAX = 128

function boundedGovernanceDiagnosticSku(value: string): { sku: string; skuTruncated: boolean } {
  const scalars = Array.from(value)
  // WHY: A row cap alone still permits multi-megabyte error payloads. Slice
  // complete Unicode scalars so diagnostics stay valid JSON and bounded.
  return {
    sku: scalars.slice(0, GOVERNANCE_DIAGNOSTIC_SKU_SCALARS_MAX).join(''),
    skuTruncated: scalars.length > GOVERNANCE_DIAGNOSTIC_SKU_SCALARS_MAX,
  }
}

export async function importMenu(venueId: string, data: ImportMenuData, actor: CatalogActor) {
  let categoriesCreated = 0
  let productsCreated = 0
  let productsUpdated = 0
  let modifierGroupsCreated = 0
  let modifiersCreated = 0
  let productsArchived = 0
  let productsRestored = 0
  let productsKeptOnRecipe = 0
  let productsKeptUntracked = 0
  // Variantes: su nombre, categoría, foto y extras vienen del padre; el archivo no los pisa (se actualiza lo suyo: precio…).
  let variantesConservadas = 0
  // Variantes archivadas que el archivo trae de vuelta pero cuyo padre ya tiene 250 vivas: se quedan archivadas (tope del padre).
  let variantesSinCupo = 0
  // Ronda 1 (N2): padres que esta importación archiva (3c, en «reemplazar») o revive; su bitácora va DESPUÉS del commit.
  const familiasArchivadas: string[] = []
  const familiasRestauradas: string[] = []
  // Bloque 5 (V8): familias que el archivo crea o a las que les suma tallas (bitácora después del commit, como las de arriba).
  const familiasCreadasIds: string[] = []
  const familiasAmpliadas: string[] = []
  let tallasEnFamilias = 0
  // Tallas archivadas cuya familia (archivada) ya tiene otra viva con su identidad: no revive (Codex r5 R5-1, familia 2).
  let variantesDeFamiliaReemplazada = 0
  // Filas con `family` de un SKU que ya existía suelto: se actualiza como hoy; no se agrupa solo.
  let sueltosQueYaExistian = 0
  const rechazadas: FilaDeFamiliaRechazada[] = []
  const createdById = actor.type === 'HUMAN' ? actor.staffId : null

  // Variantes (V8): sólo con PRODUCT_VARIANTS el archivo arma familias. En Gratis, `family` se ignora sin validar y la fila entra suelta.
  const filasConFamilia = data.categories.flatMap(c => c.products).filter(p => p.family)
  const conFamilias = filasConFamilia.length > 0 && (await venueHasFeatureAccess(venueId, 'PRODUCT_VARIANTS'))
  const filasConFamiliaSinPlan = conFamilias ? 0 : filasConFamilia.length
  // El SKU de una fila de familia se guarda recortado (allocateSkus); si se buscara crudo, re-importar el mismo archivo no encontraría
  // la talla y diría «ya lo usa otro producto». Se recorta aquí, antes de cualquier búsqueda (Task 5, revisión). Edita la fila en su lugar.
  if (conFamilias) for (const p of filasConFamilia) p.sku = p.sku.trim()
  // Cada producto, una vez: con el mismo SKU en dos filas quedaban opciones de la que perdía (hz:2cf27d4c:D2, Codex r9 #2). El panel ya no lo deja.
  const skus = new Set<string>()
  for (const { sku } of data.categories.flatMap(c => c.products)) {
    // Vacío no es un SKU repetido: a esas tallas se les genera el suyo (Codex r10 #4).
    if (sku && skus.has(sku))
      throw new AppError(
        `El SKU «${boundedGovernanceDiagnosticSku(sku).sku}» está en dos productos de tu archivo: cada producto lleva el suyo. No se guardó nada.`,
        400,
      )
    skus.add(sku)
  }
  // Marca (hz:5fad4f26:D18): sólo las filas que la traen (un archivo sin la columna no lee nada más). Se resuelve DENTRO de la
  // transacción, después de la guardia del catálogo que bloquea el negocio (Codex D18 #4): ver `marcasDeLaImportacion` abajo.
  const filasConMarca = data.categories.flatMap(c => c.products).filter(p => p.brand !== undefined)
  // Productos que ya existían y a los que el archivo les cambia la marca: su PRODUCT_UPDATED va DESPUÉS del commit (Codex D18 #4).
  const marcasCambiadas: Array<{ productId: string; from: string | null; to: string }> = []

  // Una clase, una cita, algo digital o un donativo no llevan existencias: se rechaza el archivo entero ANTES de escribir nada
  // (misma regla y mensaje que el alta y la edición de producto en el dashboard y en Artículos de Android/iOS).
  const sinExistencias = data.categories.flatMap(c => c.products).find(p => isNonInventoriable(p.type || 'FOOD', asksForQuantity(p)))
  if (sinExistencias)
    throw new AppError(`${NON_INVENTORIABLE_MESSAGE} (SKU ${boundedGovernanceDiagnosticSku(sinExistencias.sku).sku})`, 400)

  // hz:2cf27d4c:D2: los precios de los modificadores que ya existen los decide el archivo, pero con el «sí» de la persona, y quien sabe
  // cuáles cambian es esta función, no el panel: los escribe, y si al final la lista no es la que la persona vio, deshace todo y se la manda
  // (409) con una marca; el panel la enseña y manda otra vez el archivo con la marca. Sin `modifierPricesSeen` (panel viejo, script del operador)
  // «combinar» deja el precio que ya tenían.
  const vista = data.mode === 'merge' ? data.modifierPricesSeen : undefined
  const preciosCambiados = new Map<string, Omit<PrecioPorConfirmar, 'productos'> & { groupId: string }>()
  // Un modificador tiene UN precio en su grupo: con dos en el archivo se cobraría el de otro producto. Se mira en el grupo donde de verdad
  // cae cada fila: dos grupos con el mismo nombre pueden costar distinto. Las filas sólo juntan; se escribe todo junto al final, así que
  // no importa su orden (dirección de la r8).
  const pedidas = new Map<string, OpcionPedida>()
  /** Lo que dijo la primera fila de cada grupo sobre repetir una opción (hz:e8fc64b1:D9). */
  const repetir = new Map<string, { si: boolean; donde: string }>()
  const modificadoresMalos = new Set<string>()
  const donde = (p: FilaImport) => `«${p.name}» (SKU ${boundedGovernanceDiagnosticSku(p.sku).sku})`
  // Una fila a medias (el grupo sin sus modificadores) no entra en ningún modo; el panel viejo sí la mandaba (Codex r2 #4, r10 #2). La de una
  // familia no: sus modificadores son los del padre y se rechaza sola, con su motivo.
  for (const p of data.categories.flatMap(c => c.products).filter(p => !(conFamilias && p.family)))
    for (const grupo of p.modifierGroups ?? [])
      if (grupo.modifiers.length === 0)
        modificadoresMalos.add(
          `El grupo «${grupo.name}» de ${donde(p)} no trae ningún modificador: escríbelos o quita el grupo de esa fila`,
        )
  if (modificadoresMalos.size) throw modificadoresRechazados(modificadoresMalos)

  const importacion = prisma.$transaction(
    async tx => {
      // Orden de candados: organización (sumar tallas puede escribir el IVA de su familia) → cerco del negocio → familias → productos.
      if (conFamilias) await bloquearParaCambiarIva(tx, { venueId })
      const incomingProducts = data.categories.flatMap((category, categoryIndex) =>
        category.products.map((product, productIndex) => ({ product, categoryIndex, productIndex })),
      )
      let wouldCreate = incomingProducts
      try {
        await assertLegacyCatalogGovernanceComputedForVenue(tx, { venueId, operation: 'CREATE', actor }, async () => {
          const existingSkus =
            data.mode === 'replace' || incomingProducts.length === 0
              ? new Set<string>()
              : new Set(
                  (
                    await tx.product.findMany({
                      // Plan 5 (D3): an ARCHIVED SKU counts as a creation — restoring puts a product back on sale, like creating it.
                      where: { venueId, sku: { in: incomingProducts.map(entry => entry.product.sku) }, deletedAt: null },
                      select: { sku: true },
                    })
                  ).map(product => product.sku),
                )
          wouldCreate = data.mode === 'replace' ? incomingProducts : incomingProducts.filter(entry => !existingSkus.has(entry.product.sku))
          return wouldCreate.length > 0
        })
      } catch (error) {
        if (error instanceof AppError && error.code === 'CATALOG_GOVERNANCE_REQUIRED') {
          throw new AppError(error.message, 422, true, error.code, {
            action: 'OPEN_MASTER_CATALOG',
            total: wouldCreate.length,
            truncated: wouldCreate.length > GOVERNANCE_DIAGNOSTIC_ROWS_MAX,
            errors: wouldCreate.slice(0, GOVERNANCE_DIAGNOSTIC_ROWS_MAX).map(entry => ({
              categoryOrdinal: entry.categoryIndex + 1,
              productOrdinal: entry.productIndex + 1,
              ...boundedGovernanceDiagnosticSku(entry.product.sku),
              code: 'CATALOG_GOVERNANCE_REQUIRED',
            })),
          })
        }
        throw error
      }

      // Marca (Codex D18 #4): con el negocio ya bloqueado por la guardia, dos guardados no leen a la vez y no nacen dos formas de la
      // misma marca. Limpia y con la forma que ya guarda el negocio (buscada exacto por clave), o la de una fila anterior del archivo.
      if (filasConMarca.length > 0) {
        const pedidas = filasConMarca.map(p => limpiarMarca(p.brand)).filter((m): m is string => m !== null)
        marcasDeLaImportacion(filasConMarca, pedidas.length > 0 ? await formasGuardadas(tx, venueId, pedidas) : new Map())
      }

      // Variantes (V8): las filas con familia se clasifican ANTES de escribir nada y antes de la limpieza de «reemplazar». La forma
      // va antes de elegir actualizar o crear (Codex r4 H3): una familia inválida rechaza la fila entera aunque su SKU exista. Una
      // fila nueva no se crea en la primera pasada: se junta por llave (`key` o el nombre normalizado) y va a la segunda.
      const fueraDeLaPrimeraPasada = new Set<FilaImport>()
      const familiasDelArchivo: FamiliaDelArchivo[] = []
      if (conFamilias) {
        const conFamilia = incomingProducts.filter(entry => entry.product.family)
        const existentes = new Map(
          (
            await tx.product.findMany({
              where: { venueId, sku: { in: conFamilia.map(entry => entry.product.sku) } },
              select: { sku: true, productGroupId: true },
              take: conFamilia.length, // único por (negocio, SKU)
            })
          ).map(p => [p.sku, p]),
        )
        const porLlave = new Map<string, FamiliaDelArchivo>()
        for (const { product: p, categoryIndex, productIndex } of conFamilia) {
          const forma = leerFamiliaDeFila(p)
          if (typeof forma === 'string') {
            rechazadas.push(rechazoDe(p, forma))
            fueraDeLaPrimeraPasada.add(p)
            continue
          }
          const ya = existentes.get(p.sku)
          if (ya) {
            if (!ya.productGroupId) sueltosQueYaExistian++
            continue // la rama «actualizar» de hoy
          }
          fueraDeLaPrimeraPasada.add(p)
          const llave = forma.key ? `key:${forma.key}` : `nombre:${claveFamilia(forma.name)}`
          let fam = porLlave.get(llave)
          if (!fam) porLlave.set(llave, (fam = { key: forma.key, name: forma.name, filas: [] }))
          fam.filas.push({ p, catIndex: categoryIndex, prodIndex: productIndex, optionNames: forma.optionNames, values: forma.values })
        }
        const nombres = new Set<string>()
        for (const fam of porLlave.values()) {
          if (nombres.has(claveFamilia(fam.name))) {
            rechazadas.push(...fam.filas.map(f => rechazoDe(f.p, 'Otra familia del archivo ya se llama así')))
            continue
          }
          nombres.add(claveFamilia(fam.name))
          const plan = await planearFamilia(tx, venueId, fam, createdById)
          rechazadas.push(...plan.malas.map(m => rechazoDe(m.fila.p, m.motivo)))
          if (plan.buenas.length) familiasDelArchivo.push({ ...fam, filas: plan.buenas })
        }
        if (data.mode === 'replace' && rechazadas.length) throw filasMalasEnReemplazo(rechazadas)
      }
      // WHY: Fence, current-SKU inspection and bounded diagnostics all finish
      // before replace archives or any menu write, so stale preflight cannot
      // reject a row created while waiting or leave a partially replaced menu.
      // REPLACE MODE (plan 5, D2): the old menu goes, but NO product is ever hard-deleted — the ones the file does not bring are
      // ARCHIVED (their sales, IVA, recipe, inventory, kardex and live payment links stay); the ones it brings are updated
      // below, and an archived SKU comes back (D3). Assignments and menus are deleted as before; modifiers are never deleted either
      // (D16): they are turned off, and a file that brings the name back reuses the same row.
      const usadoPorFamilia: Prisma.ModifierGroupWhereInput = {
        OR: [{ productGroupLinks: { some: {} } }, { products: { some: { product: { productGroupId: { not: null } } } } }],
      }
      // D17 (Codex r2-r4): los extras que el archivo conserva o crea. «Reemplazar» apaga los demás AL FINAL, no al principio: quitar un
      // extra ya no lo destruye, así que un grupo puede tener dos con el mismo nombre (el quitado y el vigente), y buscarlos todavía
      // prendidos deja que gane el vigente. Crece con el archivo, no con el catálogo.
      const extrasDelArchivo = new Set<string>()
      // hz:5fad4f26:D8: los grupos que el archivo crea, reusa o enlaza a un producto; se revisan al final (Codex r1 y r2).
      const gruposConReglasDelArchivo = new Set<string>()
      const gruposNuevos = new Map<string, string>() // los que crea esta importación, por nombre
      const gruposDeLaFila = new Map<string, string[]>() // por producto: lo demás se quita al final
      const productosNuevos: string[] = []
      // Codex r5: un SKU archivado que el archivo restaura vuelve a venderse con los grupos que conserve, los traiga el CSV o no.
      const productosRestaurados: string[] = []
      // Una variante lleva los modificadores de su padre: los de su fila no se leen.
      const conGrupos = incomingProducts.map(entry => entry.product).filter(p => p.modifierGroups?.length && !fueraDeLaPrimeraPasada.has(p))
      const deVariantes = conGrupos.length
        ? await tx.product.findMany({
            where: { venueId, productGroupId: { not: null }, sku: { in: conGrupos.map(p => p.sku) } },
            select: { sku: true },
            take: conGrupos.length, // único por (negocio, SKU)
          })
        : []
      const skusDeVariantes = new Set(deVariantes.map(p => p.sku))
      const { destino, usaba, guardadas } = await gruposDelArchivo(
        tx,
        venueId,
        data.mode,
        conGrupos.filter(p => !skusDeVariantes.has(p.sku)),
        (nombre, cuantos, fila) =>
          modificadoresMalos.add(
            `Tienes ${cuantos} grupos de modificadores que se llaman «${nombre}» y no sabemos cuál lleva ${donde(fila)}: en Grupos ` +
              `Modificadores, ponle otro nombre a cada uno, y en tu archivo usa el que lleva cada producto`,
          ),
      )
      if (modificadoresMalos.size) throw modificadoresRechazados(modificadoresMalos)
      if (data.mode === 'replace') {
        // Codex #8: the ARCHIVED families the file brings back (an archived variant of theirs is in it). Under the Venue fence
        // no family writer moves in between (they take it FOR SHARE first). Their category is not turned off (step 5), so the
        // family comes back visible — and one turned off by hand stays off.
        const revivir = (
          await tx.productGroup.findMany({
            where: {
              venueId,
              deletedAt: { not: null },
              products: { some: { deletedAt: { not: null }, sku: { in: incomingProducts.map(entry => entry.product.sku) } } },
            },
            select: { id: true },
            take: incomingProducts.length, // each file SKU revives at most one family
          })
        ).map(g => g.id)
        const familiaVivaOQueVuelve: Prisma.ProductGroupWhereInput = { OR: [{ deletedAt: null }, { id: { in: revivir } }] }

        // 2-3. Modifiers and groups (plan 5, P5-R15; D16, founder 9-nov, A): none is deleted. They are turned OFF with all their
        //      extras: deleting would cascade a live payment link's paid extra away, unlink a recipe, drop price history and reject
        //      an offline sale that still carries the extra. Lock the venue's groups and extras FIRST (after the Venue fence), so a
        //      link or recipe being saved finishes before this runs. A group ANY family uses — live or archived, through the parent
        //      or its variants' links — is the family's, not the file's: not turned off, its extras too (Variantes, Codex #1, ronda 2).
        await tx.$executeRaw`SELECT 1 FROM "ModifierGroup" WHERE "venueId" = ${venueId} FOR UPDATE`
        await tx.$executeRaw`SELECT 1 FROM "Modifier" m JOIN "ModifierGroup" g ON g."id" = m."groupId" WHERE g."venueId" = ${venueId} FOR UPDATE OF m`
        // (los extras se apagan al final, ya con los del archivo escritos: ver `extrasDelArchivo`)
        // Sólo los vivos: un archivado conserva su `updatedAt`, y con nombres repetidos la búsqueda de abajo elige al que estaba vivo.
        await tx.modifierGroup.updateMany({ where: { venueId, active: true, NOT: usadoPorFamilia }, data: { active: false } })

        // 4. Archive (never delete) the products the file does not bring
        productsArchived = await archivarProductos(
          tx,
          { venueId, sku: { notIn: incomingProducts.map(entry => entry.product.sku) } },
          actor.type === 'HUMAN' ? actor.staffId : null,
          familiasArchivadas,
        )

        // Product-modifier links — only LOOSE products' (variants keep their parent's; rondas 2-3, N1). Not the one with a
        // family's group that has no options: the file could not bring it, so its absence says nothing (hz:2cf27d4c:D2, Codex r8 #3). Only
        // for the products the file brings (also an archived one that comes back, r10 #3): uploading it twice leaves the same links (r9 #1).
        await tx.productModifierGroup.deleteMany({
          where: {
            product: { venueId, productGroupId: null },
            NOT: {
              product: { sku: { in: incomingProducts.map(entry => entry.product.sku) } },
              group: { active: true, modifiers: { none: { active: true } }, ...usadoPorFamilia },
            },
          },
        })

        // 5. Menu structure. Categories (D4): the ones with no product at all are deleted; the rest keep archived products
        //    (`Product.categoryId` is RESTRICT) and are turned OFF — the loop below turns back ON the ones the file brings.
        await tx.menuCategoryAssignment.deleteMany({ where: { menu: { venueId } } })
        // Variantes (decisión 3b): `ProductGroup.categoryId` también es RESTRICT — una que referencia una familia se apaga.
        await tx.menuCategory.deleteMany({ where: { venueId, products: { none: {} }, productGroups: { none: {} } } })
        // Ronda 1 (N1): la de una familia VIVA tampoco se apaga — sus variantes no cambian de categoría con el archivo. Corre
        // después del paso 4: la familia que se quedó sin variantes ya se archivó y su categoría sí se apaga. Codex #8: la de
        // una familia que el archivo revive, tampoco (sin eso la familia vuelve invisible). La que ya estaba apagada, sigue así.
        await tx.menuCategory.updateMany({
          where: { venueId, NOT: { productGroups: { some: familiaVivaOQueVuelve } } },
          data: { active: false },
        })
        await tx.menu.deleteMany({ where: { venueId } })
      }

      // Get or create default menu for imported items
      let defaultMenu = await tx.menu.findFirst({
        where: { venueId, name: 'Main Menu' },
      })

      if (!defaultMenu) {
        defaultMenu = await tx.menu.create({
          data: {
            venueId,
            name: 'Main Menu',
            description: 'Imported menu',
            active: true,
            displayOrder: 0,
          },
        })
      }

      // Process categories and products
      const categoriaDe: string[] = [] // por índice de categoría del archivo: la de las familias que se crean en la segunda pasada
      for (const [catIndex, categoryData] of data.categories.entries()) {
        // Plan 5 (D4): by name and, when none, by slug — creating another one with the same slug would hit @@unique([venueId, slug]).
        // Categoría eliminada (encargo bc1dcc): la viva con ese nombre gana; si no, la del slug (viva o eliminada: el slug no cambia
        // al eliminar); si no, una eliminada con ese nombre. La eliminada vuelve (abajo): el archivo la trae de nuevo, como F5-1.
        let category =
          (await tx.menuCategory.findFirst({ where: { venueId, name: categoryData.name, deletedAt: null } })) ??
          (await tx.menuCategory.findFirst({ where: { venueId, slug: categoryData.slug } })) ??
          (await tx.menuCategory.findFirst({
            where: { venueId, name: categoryData.name, deletedAt: { not: null } },
            orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
          }))

        if (!category) {
          // Create new category
          category = await tx.menuCategory.create({
            data: {
              venueId,
              name: categoryData.name,
              slug: categoryData.slug,
              displayOrder: catIndex,
            },
          })
          categoriesCreated++

          // Assign category to default menu
          await tx.menuCategoryAssignment.create({
            data: {
              menuId: defaultMenu.id,
              categoryId: category.id,
              displayOrder: catIndex,
            },
          })
        } else {
          // The category the file brings is sold again: replace turned OFF the ones keeping archived products and deleted every
          // menu, and one turned off by hand may not be in the main menu. `upsert`: the file may repeat a category.
          // Codex C5-2: the file adopts it (same id), so a demo one stops being demo — otherwise converting the demo venue deletes
          // it, or fails on the RESTRICT key of a product the file put in it.
          // Una eliminada vuelve a la vida en el MISMO update que la prende (el CHECK no deja prenderla sin limpiar `deletedAt`).
          const eliminada = category.deletedAt != null
          if (!category.active || category.isDemo || eliminada) {
            await tx.menuCategory.update({
              where: { id: category.id },
              data: {
                ...(category.active ? {} : { active: true }),
                ...(category.isDemo ? { isDemo: false } : {}),
                ...(eliminada ? { deletedAt: null } : {}),
              },
            })
          }
          if (data.mode === 'replace' || !category.active) {
            await tx.menuCategoryAssignment.upsert({
              where: { menuId_categoryId: { menuId: defaultMenu.id, categoryId: category.id } },
              create: { menuId: defaultMenu.id, categoryId: category.id, displayOrder: catIndex },
              update: {},
            })
          }
        }

        categoriaDe[catIndex] = category.id

        // Process products in this category
        for (const [prodIndex, productData] of categoryData.products.entries()) {
          if (fueraDeLaPrimeraPasada.has(productData)) continue
          // Check if product exists by SKU (merge mode)
          const existingProduct = await tx.product.findFirst({
            where: { venueId, sku: productData.sku },
            include: { recipe: { select: { id: true } }, inventory: { select: { id: true } } },
          })
          // Lo que se agenda conserva su tipo: el archivo del panel no conoce citas, clases ni eventos y los mandaba como comida, así que
          // exportar y volver a importar sacaba de la agenda todos los servicios (hz:3b3000c9:D4).
          const tipoDelArchivo = (productData.type || 'FOOD') as ProductType
          // Variantes: su tipo, nombre, categoría, foto y extras vienen del padre; el archivo no los pisa.
          const grupoId = existingProduct?.productGroupId ?? null
          const deGrupo = grupoId != null
          const conservaTipo = Boolean(existingProduct) && !deGrupo && !puedeCambiarDeTipo(existingProduct!.type, tipoDelArchivo)
          const tipo = existingProduct && (deGrupo || conservaTipo) ? existingProduct.type : tipoDelArchivo
          // `trackInventory` (or the Shopify loader's `inventoryByQuantity`) ⇒ el producto se cuenta «por cantidad». Antes sólo
          // se escribía la fila de Inventory y el producto no se configuraba: tenía existencias y sus ventas NO descontaban. Dos
          // excepciones, que se quedan como están y se cuentan: un producto con receta (se descontaría el producto en vez de sus
          // insumos), y uno que se apagó conservando su fila — el export del dashboard escribe `track_inventory` según si EXISTE
          // la fila, así que exportar y volver a importar lo prendería sin que nadie lo pidiera. Los que dañó la importación
          // vieja los repara su script, no esto.
          const pideCantidad = asksForQuantity(productData)
          const conReceta = existingProduct?.inventoryMethod === 'RECIPE' || Boolean(existingProduct?.recipe)
          const apagadoConFila = existingProduct?.trackInventory === false && Boolean(existingProduct?.inventory)
          // Al que conserva su tipo y no lleva existencias no se le prenden ni se le apagan: el archivo lo creía otra cosa. Lo demás sí se guarda.
          const sinExistencias = conservaTipo && (tipo === 'SERVICE' || isNonInventoriable(tipo, true))
          const porCantidad = pideCantidad && !conReceta && !apagadoConFila && !sinExistencias
          if (pideCantidad && conReceta) productsKeptOnRecipe++
          else if (pideCantidad && (apagadoConFila || sinExistencias)) productsKeptUntracked++
          // Additive fields (Shopify importer): written only when present, on create AND update — an import without them
          // (every import before them) writes exactly what it wrote before. A blank gtin is absent: '' would collide on
          // @@unique([venueId, gtin]) with the next blank one. The unit only goes with «por cantidad» (same guards as above).
          const gtin = productData.gtin?.trim()
          const shopifyImportFields: { gtin?: string; imageUrl?: string; unit?: Unit } = {
            ...(gtin ? { gtin } : {}),
            ...(productData.imageUrl ? { imageUrl: productData.imageUrl } : {}),
            ...(porCantidad && productData.inventoryByQuantity ? { unit: productData.inventoryByQuantity.unit } : {}),
          }

          let product
          if (existingProduct) {
            // Plan 5 (D3, founder's option A): an ARCHIVED SKU brings back the SAME product (same id, its history, recipe,
            // inventory and IVA) through this same update; the fence above already counted it as a creation.
            const archivado = Boolean(existingProduct.deletedAt)
            // Variantes (auditoría N6, ronda 3 N10): una variante archivada vuelve sólo si su padre tiene cupo (250 vivas). El padre
            // se bloquea (orden negocio → padre → variantes: el cerco del negocio ya está tomado) y, si estaba archivado, revive con
            // ella: una variante viva no puede colgar de un padre archivado que nadie puede editar.
            let restaurar = archivado
            if (grupoId && archivado) {
              const padre = await lockGroupForCleanup(tx, venueId, grupoId)
              const vivas = await tx.product.count({ where: { productGroupId: grupoId, deletedAt: null } })
              // Bloque 5 (Codex r5 R5-1, familia 2): una familia archivada cuya identidad (SHOPIFY o MANUAL por su llave; MANUAL
              // también por su nombre) ya tiene otra viva no revive: la talla se queda archivada y la fila no aborta el import.
              const reemplazada =
                padre.deletedAt != null &&
                (await familyIdentityConflict(
                  tx,
                  venueId,
                  { source: padre.source, name: padre.name, externalId: padre.externalId },
                  grupoId,
                )) !== null
              restaurar = !reemplazada && vivas < MAX_VARIANTS_PER_GROUP
              if (reemplazada) variantesDeFamiliaReemplazada++
              else if (!restaurar) variantesSinCupo++
              else if (padre.deletedAt) {
                await tx.productGroup.update({ where: { id: grupoId }, data: { deletedAt: null, deletedBy: null } })
                familiasRestauradas.push(grupoId)
              }
            }
            if (restaurar) {
              // P5-R16: the pre-count may have seen this SKU alive and another request archived it since (archiving does not
              // take the Venue fence). Restoring = activating ⇒ ask the fence again, in this transaction, before writing.
              // F5-2: redundant in replace by construction (its pre-count already counts every file SKU as a creation); it is
              // here for merge's race.
              await assertLegacyCatalogGovernanceForVenue(tx, { venueId, operation: 'ACTIVATE', willBeVendable: true, actor })
            }
            // Update existing product: lo de la talla (`camposDeTalla`, lo mismo que recibe una talla nueva) y, sólo si es suelto, lo
            // que en una talla agrupada es del padre.
            product = await tx.product.update({
              where: { id: existingProduct.id },
              data: {
                ...(deGrupo
                  ? {}
                  : {
                      name: productData.name,
                      // Sin la columna no se toca; vacía ('') se vacía, como siempre (hz:274c81db:D1).
                      description: productData.description === undefined ? undefined : productData.description || null,
                      type: tipo,
                      categoryId: category.id,
                      ...(productData.imageUrl ? { imageUrl: productData.imageUrl } : {}),
                    }),
                ...camposDeTalla(productData, { porCantidad, displayOrder: prodIndex }),
                // La duración de una clase no es la de la cita que se conserva. FOOD no dice nada: es lo que queda cuando el archivo no trae tipo.
                ...(conservaTipo && tipoDelArchivo !== 'FOOD' ? { duration: undefined } : {}),
                ...(restaurar ? { deletedAt: null, deletedBy: null, active: true } : {}),
              },
            })
            if (!sinExistencias) await inventarioDeLaFila(tx, product, productData, porCantidad, venueId)
            if (productData.brand && productData.brand !== (existingProduct.brand ?? null)) {
              marcasCambiadas.push({ productId: existingProduct.id, from: existingProduct.brand ?? null, to: productData.brand })
            }
            productsUpdated++
            if (restaurar) productsRestored++
            if (restaurar) productosRestaurados.push(product.id)
            if (deGrupo) variantesConservadas++
          } else {
            // Create new product
            product = await tx.product.create({
              data: {
                venueId,
                createdById: actor.type === 'HUMAN' ? actor.staffId : null,
                name: productData.name,
                sku: productData.sku,
                price: productData.price,
                cost: productData.cost ?? null,
                description: productData.description || null,
                type: productData.type || 'FOOD',
                categoryId: category.id,
                displayOrder: prodIndex,
                tags: productData.tags || [],
                allergens: productData.allergens || [],
                // Nulo es válido: el motor de reservas cae al default del venue.
                duration: productData.duration ?? null,
                trackInventory: porCantidad,
                inventoryMethod: inventoryMethodForNewProduct(porCantidad, undefined),
                ...shopifyImportFields,
                ...(productData.brand ? { brand: productData.brand } : {}),
              },
            })
            if (actor.type === 'SERVICE') {
              await writeLegacyServiceProductCreationAuditForVenue(tx, { venueId, productId: product.id, actor })
            }
            productsCreated++
            productosNuevos.push(product.id)
            await inventarioDeLaFila(tx, product, productData, porCantidad, venueId)
          }

          // Handle modifier groups — a variant's extras are its parent's: the file does not touch them (counted above)
          // En «reemplazar», una fila sin grupos deja al producto sin grupos; en «combinar» no dice nada (Codex r8 #6).
          if (!deGrupo && (data.mode === 'replace' || productData.modifierGroups?.length)) {
            // hz:5fad4f26:D8 (Codex r3 y r4): los grupos que el producto YA tenía mientras se vendía: reenlazarlos no es nuevo y no se revisa
            // (un grupo heredado que ya se vendía así no tumba el archivo). Un producto nuevo o uno archivado que este archivo restaura no se
            // estaba vendiendo: todos sus grupos se revisan.
            const yaEnlazados = existingProduct?.deletedAt ? undefined : usaba.get(productData.sku)
            const groupIds: string[] = []
            gruposDeLaFila.set(product.id, groupIds)

            for (const [groupIndex, groupData] of (productData.modifierGroups ?? []).entries()) {
              // D16: «combinar» ignora los archivados y crea uno nuevo, como cuando se borraban: ni precios viejos ni cambiarle el precio a
              // una liga vieja. «Reemplazar» sí los reusa, porque acaba de apagar a todos. Cuál es, ya se decidió (`gruposDelArchivo`).
              const nombreDelGrupo = groupData.name.trim()
              const elegido = destino.get(JSON.stringify([productData.sku, nombreDelGrupo])) ?? gruposNuevos.get(nombreDelGrupo)
              let modifierGroup = elegido ? await tx.modifierGroup.findUniqueOrThrow({ where: { id: elegido } }) : null

              if (!modifierGroup) {
                // Create new modifier group
                modifierGroup = await tx.modifierGroup.create({
                  data: {
                    venueId,
                    name: groupData.name,
                    required: groupData.required,
                    allowMultiple: groupData.allowMultiple,
                    minSelections: groupData.minSelections,
                    maxSelections: groupData.maxSelections,
                    allowRepeat: groupData.allowRepeat,
                  },
                })
                modifierGroupsCreated++
                gruposNuevos.set(nombreDelGrupo, modifierGroup.id)
                gruposConReglasDelArchivo.add(modifierGroup.id)
              } else if (data.mode === 'replace') {
                // Plan 5 (P5-R15): in replace the file is the truth. A reused group (replace archived it above) keeps its id and
                // references, and takes the file's selection rules and comes back ON. It counts as created, as when it was deleted.
                if (!modifierGroup.active) modifierGroupsCreated++
                await tx.modifierGroup.update({
                  where: { id: modifierGroup.id },
                  data: {
                    active: true,
                    required: groupData.required,
                    allowMultiple: groupData.allowMultiple,
                    minSelections: groupData.minSelections,
                    maxSelections: groupData.maxSelections,
                    allowRepeat: groupData.allowRepeat, // ausente: un archivo de antes no lo dice, se queda como estaba (hz:e8fc64b1:D9)
                    ...(modifierGroup.isDemo ? { isDemo: false } : {}), // Codex C5-2: adopted by the file
                  },
                })
                gruposConReglasDelArchivo.add(modifierGroup.id)
              } else if (!modifierGroup.active || modifierGroup.isDemo) {
                // Merge keeps today's behaviour (an existing group is not overwritten); it only turns back ON one that was off, and
                // (Codex C5-2) a demo one the file adopts stops being demo, or converting the venue would delete it with its links.
                await tx.modifierGroup.update({
                  where: { id: modifierGroup.id },
                  data: { active: true, ...(modifierGroup.isDemo ? { isDemo: false } : {}) },
                })
              }

              // Assign modifier group to product. hz:5fad4f26:D8 (Codex r2): un grupo ya existente que no se puede cumplir, enlazado a
              // un producto que no lo tenía, lo dejaría sin vender: también se revisa.
              if (!yaEnlazados?.has(modifierGroup.id)) gruposConReglasDelArchivo.add(modifierGroup.id)
              groupIds.push(modifierGroup.id)
              const vinculo = { productId: product.id, groupId: modifierGroup.id }
              await tx.productModifierGroup.upsert({
                where: { productId_groupId: vinculo },
                create: { ...vinculo, displayOrder: groupIndex },
                update: { displayOrder: groupIndex },
              })

              // Un grupo se repite o no en todos sus productos: si dos filas no dicen lo mismo, no se adivina (hz:e8fc64b1:D9, Codex r1 #1).
              const aqui = { si: groupData.allowRepeat === true, donde: donde(productData) }
              const antes = repetir.get(modifierGroup.id) ?? aqui
              repetir.set(modifierGroup.id, antes)
              if (antes.si !== aqui.si)
                modificadoresMalos.add(
                  `El grupo «${groupData.name}» se puede repetir en ${(antes.si ? antes : aqui).donde} y en ${(antes.si ? aqui : antes).donde} no: ` +
                    'escríbelo igual en los dos, o ponle otro nombre en uno',
                )

              // Sus opciones: aquí sólo se juntan
              const enEstaFila = new Map<string, number>()
              for (const { name, price: delArchivo, maxQuantity, durationMin } of groupData.modifiers) {
                const price = new Prisma.Decimal(delArchivo).toDecimalPlaces(2).toNumber() // como lo guarda la base
                const clave = JSON.stringify([modifierGroup.id, name.trim()])
                const veces = (enEstaFila.get(clave) ?? 0) + 1
                enEstaFila.set(clave, veces)
                const ya = pedidas.get(clave)
                if (!ya)
                  pedidas.set(clave, {
                    groupId: modifierGroup.id,
                    grupo: modifierGroup.name,
                    name,
                    precio: price,
                    maxQuantity,
                    durationMin,
                    donde: donde(productData),
                    veces,
                  })
                else if (ya.precio !== price)
                  modificadoresMalos.add(
                    `«${name}» del grupo «${groupData.name}» cuesta $${ya.precio.toFixed(2)} en ${ya.donde} y ` +
                      `$${price.toFixed(2)} en ${donde(productData)}: deja un solo precio, o ponle otro nombre al grupo en uno de los dos`,
                  )
                else if (antes.si === aqui.si && ya.maxQuantity !== maxQuantity)
                  modificadoresMalos.add(
                    `«${name}» del grupo «${groupData.name}» se puede repetir ${hastaCuantas(ya.maxQuantity)} en ${ya.donde} y ` +
                      `${hastaCuantas(maxQuantity)} en ${donde(productData)}: escríbelo igual en los dos, o ponle otro nombre al grupo en uno`,
                  )
                else if (ya.durationMin !== durationMin)
                  modificadoresMalos.add(
                    `«${name}» del grupo «${groupData.name}» ${cuantosMinutos(ya.durationMin)} en ${ya.donde} y ` +
                      `${cuantosMinutos(durationMin)} en ${donde(productData)}: escríbelo igual en los dos, o ponle otro nombre al grupo en uno`,
                  )
                else ya.veces = Math.max(ya.veces, veces)
              }
            }
          }
        }
      }
      if (modificadoresMalos.size) throw modificadoresRechazados(modificadoresMalos)

      // hz:2cf27d4c:D2: las opciones, con todas las filas ya juntas y las que había al apartarlas. De las que se llaman igual se toman tantas
      // como traiga el archivo («Exportar» las escribe todas): primero las prendidas, luego la que ya tiene ese precio (si la persona borró
      // la otra, se queda la suya con su insumo) y luego la más nueva. Las que falten se crean.
      // ponytail: «la más nueva» es el id cuid más alto (Modifier no tiene fechas).
      const deFamilia = new Set(
        data.mode === 'merge' || !pedidas.size
          ? []
          : (
              await tx.modifierGroup.findMany({
                where: { id: { in: [...new Set([...pedidas.values()].map(p => p.groupId))] }, ...usadoPorFamilia },
                select: { id: true },
                take: pedidas.size,
              })
            ).map(g => g.id),
      )
      for (const [clave, { groupId, grupo, name, precio, maxQuantity, durationMin, veces }] of pedidas) {
        const iguales = (guardadas.get(clave) ?? []).sort(
          (a, b) =>
            Number(b.active) - Number(a.active) ||
            Number(Number(b.price) === precio) - Number(Number(a.price) === precio) ||
            (a.id < b.id ? 1 : -1),
        )
        // Un panel viejo no pregunta por el precio: si ya existe una, crear la repetida dejaría dos con precios distintos (Codex r11 #2).
        const deseadas = data.mode === 'merge' && vista === undefined && iguales.length ? iguales.length : veces
        for (let faltan = deseadas - iguales.length; faltan > 0; faltan--) {
          const creada = await tx.modifier.create({ data: { groupId, name, price: precio, maxQuantity, durationMin } })
          extrasDelArchivo.add(creada.id)
          modifiersCreated++
        }
        for (const [i, { id, name: extra, price: hoy, durationMin: minutosDeHoy, active, isDemo }] of iguales.entries()) {
          const seQueda = i < veces
          const cambia = Number(hoy) !== precio
          if (data.mode === 'replace') {
            // La que sobra se apaga al final, con su precio; la viva de una familia no se apaga y se seguiría vendiendo al de antes (Codex r4 #3).
            if (!seQueda && !(active && deFamilia.has(groupId))) continue
            if (seQueda) extrasDelArchivo.add(id)
            // Cuenta como creado lo que antes se apagaba al principio: lo de un grupo que no es de familia (Codex r5: un grupo de familia
            // apagado a mano no se apagaba, y su extra vivo no contaba).
            if (seQueda && (!active || !deFamilia.has(groupId))) modifiersCreated++
          } else if (cambia && vista !== undefined) {
            // Entra el precio del archivo y se anota; al final se compara con lo que la persona aceptó. Dos opciones vivas con el mismo
            // nombre cambian las dos.
            preciosCambiados.set(id, { id, groupId, grupo, extra, precio: Number(hoy), precioDelArchivo: precio })
          }
          // Plan 5 (P5-R15): in replace the reused extra keeps its id (live links and past sales keep pointing at it) and takes the file's
          // price: the server prices from Modifier.price. (Codex C5-2) A demo one the file adopts stops being demo.
          const cambios = {
            ...(active ? {} : { active: true }),
            ...(cambia && (data.mode === 'replace' || vista !== undefined) ? { price: precio } : {}),
            ...(isDemo && seQueda ? { isDemo: false } : {}),
            ...(data.mode === 'replace' && seQueda && maxQuantity !== undefined ? { maxQuantity } : {}),
            // «Combinar» no cambia los minutos que ya tiene, pero sí los pone si no tenía: así se repara una sucursal que se copió cuando el
            // archivo no los traía (hz:15ec4b14:D16).
            ...(durationMin !== undefined && (data.mode === 'replace' ? seQueda : minutosDeHoy === null) ? { durationMin } : {}),
          }
          if (Object.keys(cambios).length) await tx.modifier.update({ where: { id }, data: cambios })
        }
      }

      if (data.mode === 'replace') {
        // 2-3 (D17): lo que el archivo no conservó ni creó se apaga, igual que antes se hacía al principio (D16: nunca se borra; lo de
        // una familia, tampoco se apaga). Va aquí, antes de las familias, como iba antes de ellas.
        await tx.modifier.updateMany({
          where: { group: { venueId, NOT: usadoPorFamilia }, id: { notIn: [...extrasDelArchivo] } },
          data: { active: false },
        })
      }

      // hz:2cf27d4c:D2 (Codex r4 #4, r5 #1, r6 #3): el archivo dice qué grupos lleva cada producto, y los demás se quitan. Al final, ya con las
      // opciones que puso cualquier fila: un grupo que SIGUE sin ninguna no cabe en el archivo, su falta no dice nada y se queda.
      if (gruposDeLaFila.size) {
        const quedan = [...gruposDeLaFila].flatMap(([productId, groupIds]) => groupIds.map(groupId => ({ productId, groupId })))
        await tx.$executeRaw`
          DELETE FROM "ProductModifierGroup" v
          WHERE v."productId" = ANY(${[...gruposDeLaFila.keys()]})
            AND NOT EXISTS (
              SELECT 1 FROM unnest(${quedan.map(q => q.productId)}::text[], ${quedan.map(q => q.groupId)}::text[]) AS q("productId", "groupId")
              WHERE q."productId" = v."productId" AND q."groupId" = v."groupId")
            AND EXISTS (SELECT 1 FROM "Modifier" m WHERE m."groupId" = v."groupId" AND m."active")`
      }

      // hz:5fad4f26:D8: un grupo cuyas reglas puso el archivo tiene que poderse vender con las opciones con que quedó (en
      // «reemplazar», ya sin las que el archivo no trae). Si no, se deshace TODA la importación (400) y el motivo nombra el grupo.
      for (const productId of productosRestaurados) {
        const vinculos = await tx.productModifierGroup.findMany({ where: { productId }, select: { groupId: true }, take: 500 })
        for (const v of vinculos) gruposConReglasDelArchivo.add(v.groupId)
      }
      for (const groupId of gruposConReglasDelArchivo) await exigirGrupoVendible(tx, groupId)

      // Variantes (V8), segunda pasada, por llave en el orden del archivo: se vuelve a revisar cada familia contra la base de ahora
      // (las filas sueltas de este mismo archivo ya se escribieron) y se escribe lo que entra. En «reemplazar», cualquier rechazo
      // nuevo deshace TODO (400); en «combinar», la fila se reporta y las buenas entran.
      for (const fam of familiasDelArchivo) {
        const plan = await planearFamilia(tx, venueId, fam, createdById)
        const malas = plan.malas.map(m => rechazoDe(m.fila.p, m.motivo))
        if (malas.length && data.mode === 'replace') throw filasMalasEnReemplazo(malas)
        rechazadas.push(...malas)
        if (!plan.buenas.length) continue
        const escrito = await escribirFamilia(tx, venueId, fam, plan, categoriaDe, actor)
        ;(escrito.nueva ? familiasCreadasIds : familiasAmpliadas).push(escrito.groupId)
        tallasEnFamilias += escrito.ids.length
        productsCreated += escrito.ids.length
        productosNuevos.push(...escrito.ids)
      }

      // hz:2cf27d4c:D2: ya con todo escrito (también las tallas nuevas), ¿es justo lo que la persona aceptó: los mismos precios, en los mismos
      // productos, ni uno más ni uno menos? Si no, se deshace todo y va la lista COMPLETA de ahora con su marca. Se compara cómo QUEDA, no qué
      // se movió en medio: si alguien le quitó a un producto un grupo que el archivo le pone, es lo mismo que haberlo quitado antes de importar.
      if (vista !== undefined) {
        const usos = new Map<string, { productos: number; cuales: string }>()
        for (const { groupId } of preciosCambiados.values())
          if (!usos.has(groupId)) {
            // Por id: el SKU se puede pasar a otro producto (Codex r5 #2). El que nace aquí, por SKU: su id cambia en cada intento. Con su letrero:
            // un SKU puede ser igual al id de otro (Codex r6 #4).
            const [uso] = await tx.$queryRaw<Array<{ productos: number; cuales: string }>>`
              SELECT count(*)::int AS "productos",
                md5(string_agg(CASE WHEN p."id" = ANY(${productosNuevos}) THEN 'sku:' || p."sku" ELSE 'id:' || p."id" END, chr(10) ORDER BY p."sku")) AS "cuales"
              FROM "Product" p
              WHERE p."venueId" = ${venueId} AND p."deletedAt" IS NULL AND (
                EXISTS (SELECT 1 FROM "ProductModifierGroup" v WHERE v."productId" = p."id" AND v."groupId" = ${groupId})
                OR EXISTS (SELECT 1 FROM "ProductGroupModifierGroup" f WHERE f."groupId" = p."productGroupId" AND f."modifierGroupId" = ${groupId}))`
            usos.set(groupId, uso)
          }
        const precios = [...preciosCambiados.values()].map(
          ({ groupId, ...p }): PrecioPorConfirmar => ({ ...p, productos: usos.get(groupId)!.productos }),
        )
        const deAhora = precios.length
          ? createHash('sha256')
              .update(JSON.stringify([precios, [...usos.values()]]))
              .digest('hex')
          : ''
        if (deAhora !== vista)
          throw new AppError(
            'El archivo cambia el precio de modificadores que ya tienes. Revísalos y vuelve a importar; todavía no se guardó nada.',
            409,
            true,
            'MENU_IMPORT_PRICES_TO_CONFIRM',
            { precios, vista: deAhora },
          )
      }

      // Ronda 1 (N1): «reemplazar» borró todos los menús; la categoría de una familia viva sigue prendida, pero sin lugar en el
      // menú el POS no la ve. Vuelve al menú principal, después de las del archivo (las que el archivo trae ya están). Por
      // páginas de familias, sin tope que deje alguna fuera.
      if (data.mode === 'replace') {
        for (let desde = ''; ; ) {
          const familias = await tx.productGroup.findMany({
            where: { venueId, deletedAt: null, category: { active: true }, id: { gt: desde } },
            select: { id: true, categoryId: true },
            orderBy: { id: 'asc' },
            take: 500,
          })
          if (!familias.length) break
          await tx.menuCategoryAssignment.createMany({
            data: [...new Set(familias.map(f => f.categoryId))].map(categoryId => ({
              menuId: defaultMenu.id,
              categoryId,
              displayOrder: data.categories.length,
            })),
            skipDuplicates: true,
          })
          if (familias.length < 500) break
          desde = familias[familias.length - 1].id
        }
      }
    },
    {
      // Extended timeout for large menu imports (2 minutes)
      timeout: 120000,
      maxWait: 130000,
    },
  )
  // El trigger del escritor único ganó una carrera (un producto se agrupó mientras se importaba): 409, nunca 500.
  await importacion.catch(rechazoDelEscritorUnico)
  // Ronda 1 (N2): los padres que la importación archivó (se quedaron sin variantes) o revivió, cada uno con su renglón.
  const staffIdDelActor = actor.type === 'HUMAN' ? actor.staffId : undefined
  for (const [ids, action] of [
    [familiasArchivadas, 'PRODUCT_GROUP_ARCHIVED'],
    [familiasRestauradas, 'PRODUCT_GROUP_RESTORED'],
    [familiasCreadasIds, 'PRODUCT_GROUP_CREATED'],
    [familiasAmpliadas, 'PRODUCT_GROUP_VARIANTS_ADDED'],
  ] as const) {
    for (const groupId of ids) {
      void logAction({
        venueId,
        staffId: staffIdDelActor,
        action,
        entity: 'ProductGroup',
        entityId: groupId,
        data: { reason: 'MENU_IMPORT', mode: data.mode },
      })
    }
  }

  // Marca (Codex D18 #4): cada producto existente al que el archivo le cambió la marca, con la de antes y la nueva, como la ficha.
  for (const cambio of marcasCambiadas) {
    void logAction({
      venueId,
      staffId: staffIdDelActor,
      action: 'PRODUCT_UPDATED',
      entity: 'Product',
      entityId: cambio.productId,
      data: { changes: ['brand'], brand: { from: cambio.from, to: cambio.to }, reason: 'MENU_IMPORT', mode: data.mode },
    })
  }

  // Cada extra al que el archivo le cambió el precio, con el de antes y el nuevo.
  for (const { id: entityId, extra, precio, precioDelArchivo } of preciosCambiados.values()) {
    void logAction({
      venueId,
      staffId: staffIdDelActor,
      action: 'MODIFIER_UPDATED',
      entity: 'Modifier',
      entityId,
      data: { name: extra, price: { from: precio, to: precioDelArchivo }, reason: 'MENU_IMPORT', mode: data.mode },
    })
  }

  logAction({
    venueId,
    action: 'MENU_IMPORTED',
    entity: 'Menu',
    staffId: actor.type === 'HUMAN' ? actor.staffId : undefined,
    data: {
      mode: data.mode,
      categories: categoriesCreated,
      products: productsCreated + productsUpdated,
      productsArchived,
      productsRestored,
      productsKeptOnRecipe,
      productsKeptUntracked,
      variantesConservadas,
      variantesSinCupo,
      familiasCreadas: familiasCreadasIds.length,
      tallasEnFamilias,
      filasConFamiliaSinPlan,
      sueltosQueYaExistian,
      variantesDeFamiliaReemplazada,
      filasDeFamiliaRechazadas: rechazadas.length,
      preciosDeExtrasCambiados: preciosCambiados.size,
    },
  })

  return {
    success: true,
    message: 'Menu imported successfully',
    stats: {
      categories: categoriesCreated,
      products: productsCreated + productsUpdated,
      modifierGroups: modifierGroupsCreated,
      modifiers: modifiersCreated,
      // Plan 5: nuevos y aditivos (los clientes de hoy los ignoran)
      productsArchived,
      productsRestored,
      // Filas con `trackInventory` cuyo producto se descuenta por receta: no se convirtieron.
      productsKeptOnRecipe,
      // Filas con `trackInventory` de un producto que se apagó conservando su inventario: no se volvieron a prender.
      productsKeptUntracked,
      // Variantes: su nombre, categoría, foto y extras vienen del padre; el archivo no los pisa.
      variantesConservadas,
      // Variantes archivadas que no volvieron porque su padre ya tiene 250 vivas.
      variantesSinCupo,
      // Bloque 5 (V8): familias MANUAL que creó el archivo y tallas nuevas que entraron a una familia (nueva o existente).
      familiasCreadas: familiasCreadasIds.length,
      tallasEnFamilias,
      // Filas con familia en un negocio sin PRODUCT_VARIANTS: entraron sueltas.
      filasConFamiliaSinPlan,
      // Filas con familia de un SKU que ya existía suelto: se actualizó, no se agrupó.
      sueltosQueYaExistian,
      // Tallas archivadas que no volvieron porque su familia ya tiene otra viva con su identidad.
      variantesDeFamiliaReemplazada,
      // TODAS aquí; el controlador HTTP recorta `ejemplos` a 50.
      filasDeFamiliaRechazadas: { total: rechazadas.length, ejemplos: rechazadas },
      preciosDeExtrasCambiados: preciosCambiados.size,
    },
  }
}
