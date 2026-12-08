---
title: Gestionar inventario avanzado
description: Revisa órdenes de compra, conteos, transferencias, reabastecimientos y rentabilidad.
product: dashboard
category: inventario
featureCode: AVOQADO_INVENTORY
dashboardRoutes:
  - inventory/purchase-orders
  - inventory/stock-counts
  - inventory/transfers
  - inventory/restocks
  - inventory/profitability
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-11-26
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-inventario
  - revisar-reportes-ventas
keywords:
  - órdenes de compra
  - conteo de inventario
  - transferencias
  - rentabilidad
  - la orden de compra no sube el stock
  - el conteo no coincide
  - la orden cambió mientras la editabas
  - no pudimos confirmar el guardado
  - reintentar guardar orden de compra
  - cerré la pantalla y no sé si se creó la orden
  - me salió que ya existe una orden igual
  - se duplicó mi pedido
  - orden de compra duplicada
  - guardando la orden
  - guardando proveedor
  - crear orden está apagado mientras guardo el proveedor
  - escríbelo sin comas
  - no se pudo guardar la configuración del re-orden automático
---

## Antes de empezar

Inventario avanzado sirve para pasar de revisar existencias a controlar abastecimiento, auditoría y rentabilidad. Antes de crear o revisar
movimientos, confirma que ingredientes, unidades, proveedores y recetas estén bien configurados. Si esos datos base están mal, las órdenes
de compra, conteos y rentabilidad también saldrán mal.

Ten en cuenta que algunas pantallas son operativas y otras son de auditoría. Conteos y transferencias pueden existir para revisar eventos ya
creados por el equipo, mientras que órdenes de compra y rentabilidad requieren decisiones administrativas.

## Pasos

1. Abre **Inventario > Pedidos** para revisar pedidos a proveedores.
2. Verifica proveedor, ingredientes, cantidades, costo, estado y fecha esperada.
3. Usa **Conteos de inventario** para auditar recuentos físicos y diferencias.
4. Revisa **Transferencias** cuando existan movimientos entre ubicaciones o áreas.
5. Consulta **Reabastecimientos pendientes** para identificar necesidades cuando la pantalla esté disponible.
6. Entra a **Rentabilidad** para comparar precio, costo, margen y productos que necesitan revisión.
7. Antes de ajustar stock o precios, guarda evidencia del dato que explica el cambio.

## Problemas frecuentes

Si una orden de compra no actualiza stock, revisa si fue recibida o sigue pendiente. Si un conteo no coincide, revisa fecha, usuario y
movimientos posteriores. Si una transferencia no aparece, confirma sucursal y rango de fechas. Si rentabilidad muestra margen bajo, valida
receta, costo de ingrediente y precio de venta antes de cambiar el producto.

Si al guardar una orden de compra ves **Escríbelo sin comas y con punto decimal**, escribe cantidades, precios e impuestos sin comas de
miles y con punto decimal (1500 o 1.5). Si ves **La orden cambió mientras la editabas; ábrela de nuevo.**, revisa la versión vigente que
aparece junto a lo que escribiste. Abre **Editar** o **Editar tarifas** de nuevo para aplicar tu cambio sobre esa versión. Si ves **Esta
captura ya se guardó con otros datos. Ábrela de nuevo.**, abre la orden de nuevo antes de editarla.

Al elegir **Crear Orden**, la orden queda **Confirmada** en ese mismo guardado. **Guardar como Borrador** la deja en **Borrador**. Si ves
**Para confirmar la orden necesitas el permiso de editar órdenes de compra. Pídeselo a tu administrador.**, aún puedes guardar el borrador.

Para dar de alta a un proveedor desde **Crear Orden**, busca su nombre y toca **Crear «nombre»**. Se abre la ventana **Detalles del Nuevo
Proveedor** sobre la orden. Toca **Guardar Proveedor**. Mientras ves **Guardando proveedor…**, los campos y la orden quedan bloqueados.
Al guardar un proveedor nuevo, la ventana se cierra y aparece su nombre en la orden. Si ves **Elegir** seguido del nombre del proveedor
existente, revisa el correo que aparece junto a su nombre (o **Sin correo**) y toca el botón para usar esa ficha. Si sólo ves **Ese proveedor
ya existe. Elígelo de la lista.**, cierra la ventana y selecciónalo en la lista de proveedores. Si ves **Ese proveedor ya existe pero está
desactivado. Actívalo en Proveedores.**, abre **Inventario > Proveedores** para activar su ficha si aparece ahí. Mientras la orden dice
**Guardando la orden…**, espera a que termine para cambiar datos.

Si ves **No pudimos confirmar el guardado** y la captura sigue abierta, toca **Reintentar**. El panel repite el mismo envío aunque el
proveedor ya no aparezca en la lista. Si cerraste la captura, busca el folio en **Inventario > Pedidos** de la misma sucursal antes de
volver a capturar la compra.

Al tocar **Crear Orden**, puedes ver **Hace … min se creó OC-… con los mismos artículos de este proveedor. ¿Es la misma compra?**. El panel
encontró una orden de esa sucursal en los últimos 30 minutos con el mismo proveedor y los mismos artículos, cantidades, unidades,
presentaciones y precios. Toca **Ver orden** para revisar el folio en otra pestaña. Vuelve a la pestaña de la captura y, si es otra compra,
toca **Sí, crear otra**. Si apareció otra coincidencia, el panel te muestra ese folio para que lo revises. Al editar la captura, el aviso
anterior desaparece. **Guardar como Borrador** se puede usar sin ese aviso.

Si compraste en kilos un insumo que almacenas en gramos, **Editar** y **Duplicar** muestran kilos en la cantidad. Al cambiar el artículo, la
cantidad usa la unidad del artículo nuevo. Si la orden ya tenía dos cajas de 12, **Editar** conserva 12 por caja al corregir cantidad o
precio o al volver a elegir la misma «Caja». Para tomar la equivalencia vigente del catálogo, quita ese renglón y agrega de nuevo el
artículo y su presentación. Si es el único renglón, agrega el nuevo primero y después quita el anterior. Al **Duplicar**, la compra nueva
usa la equivalencia vigente de cada presentación.

Si dice **La orden que guardaste se eliminó después. Revisa la lista.**, vuelve a **Pedidos** y revisa las órdenes que quedan. Si el
servidor rechazó la captura, el mensaje indica qué corregir. Si ves **No se encontraron estos insumos en la sucursal**, revisa que los
insumos de la captura sigan disponibles en esa sucursal.

Si **Editar** y **Editar tarifas** están apagados y aparece **No pudimos actualizar la orden.**, toca **Reintentar** en el detalle antes de
editar.

Si pierdes internet antes de tocar **Guardar** en **Inventario > Re-orden automático**, verás **No se pudo guardar la configuración**.
Lo que escribiste sigue en la pantalla y puedes editarlo. Cuando vuelva la conexión, toca **Guardar** de nuevo.

## Cómo investigar diferencias

Empieza por historial y conteos antes de modificar cantidades. Después revisa órdenes recibidas, transferencias y recetas que descuentan
ingredientes. Para rentabilidad, valida unidad de compra contra unidad de consumo; muchas diferencias nacen de gramos, piezas, litros o
porciones mal convertidas.

Si un producto es rentable en papel pero no en operación, revisa modificadores, mermas, descuentos y promociones. La rentabilidad del menú
depende tanto de costos como de cómo se vende el producto.

## Cuándo pedir ayuda

Escala a soporte si una orden recibida no mueve inventario, si un conteo guardado desaparece, si una transferencia muestra cantidades
incorrectas o si rentabilidad calcula costos que no coinciden con recetas revisadas. Incluye ingrediente, producto, fecha, sucursal y
captura del historial.
