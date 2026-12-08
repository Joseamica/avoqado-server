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
  - tienes una orden sin confirmar
  - cerré la pantalla y no sé si se creó la orden
  - ya existe una orden igual
  - orden de compra duplicada
  - escríbelo sin comas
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

Si ves **No pudimos confirmar el guardado**, toca **Reintentar**. El panel repite ese mismo guardado y muestra el folio si la orden sigue en
la lista. Si cerraste o recargaste después de pulsar **Crear Orden**, vuelve a **Crear Orden de Compra** en la misma sucursal, con el mismo
usuario y navegador. Durante 24 horas puede aparecer **Tienes una orden sin confirmar**. **Reintentar** recupera el folio si ya se guardó.
**Descartar** quita el intento del navegador y deja intacta cualquier orden que ya se haya creado.

Si ves **Ya existe una orden igual: OC-…**, se encontró una compra de las últimas 24 horas en esa sucursal, con el mismo proveedor,
renglones y total. **Ver orden** abre el folio existente. Toca **Crear otra de todos modos** sólo si necesitas un segundo pedido igual.

Si dice **La orden que guardaste se eliminó después. Revisa la lista.**, vuelve a **Pedidos** y revisa las órdenes que quedan. Si el
servidor rechazó la captura, puedes corregir los datos en el formulario.

Si **Editar** y **Editar tarifas** están apagados y aparece **No pudimos actualizar la orden.**, toca **Reintentar** en el detalle antes de
editar.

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
