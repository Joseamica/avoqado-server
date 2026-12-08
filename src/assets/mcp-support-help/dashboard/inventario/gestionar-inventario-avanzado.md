---
title: Gestionar inventario avanzado
description: Revisa órdenes de compra, conteos, transferencias, reabastecimientos y rentabilidad.
product: dashboard
category: inventario
featureCode: AVOQADO_INVENTORY
dashboardRoutes:
  - inventory/purchase-orders
  - inventory/auto-reorder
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
  - la orden automática aparece por enviar
  - el proveedor no recibió la orden automática
  - la orden de compra no sube el stock
  - el conteo no coincide
---

## Antes de empezar

Inventario avanzado sirve para pasar de revisar existencias a controlar abastecimiento, auditoría y rentabilidad. Antes de crear o revisar movimientos, confirma que ingredientes, unidades, proveedores y recetas estén bien configurados. Si esos datos base están mal, las órdenes de compra, conteos y rentabilidad también saldrán mal.

Ten en cuenta que algunas pantallas son operativas y otras son de auditoría. Conteos y transferencias pueden existir para revisar eventos ya creados por el equipo, mientras que órdenes de compra y rentabilidad requieren decisiones administrativas.

## Pasos

1. Abre **Inventario > Pedidos** para revisar pedidos a proveedores.
2. Verifica proveedor, ingredientes, cantidades, costo, estado y fecha esperada.
3. Usa **Conteos de inventario** para auditar recuentos físicos y diferencias.
4. Revisa **Transferencias** cuando existan movimientos entre ubicaciones o áreas.
5. Consulta **Reabastecimientos pendientes** para identificar necesidades cuando la pantalla esté disponible.
6. Entra a **Rentabilidad** para comparar precio, costo, margen y productos que necesitan revisión.
7. Antes de ajustar stock o precios, guarda evidencia del dato que explica el cambio.

## Enviar una orden del reorden automático

1. Abre el correo del reorden y toca **Revisar y enviar**. También puedes abrir **Inventario > Pedidos > Por enviar** en el panel.
   Si falla la lista general de pedidos, el panel carga **Por enviar** por separado. Si falla también esa carga, toca **Reintentar**.
2. Si el panel pide iniciar sesión, usa tu cuenta con permiso para gestionar el inventario de esa sucursal.
3. Revisa el proveedor, su correo, la dirección de entrega, las cantidades y el **Total con IVA**. Toca **Enviar al proveedor** para confirmar.
   Si el botón está apagado y ves «El reorden automático está apagado», actívalo en **Inventario > Re-orden automático**. Si el aviso
   dice que el reorden automático no está incluido en tu plan actual, revisa **Tu plan**. Si el panel avisa que no pudo actualizar
   la lista, toca **Reintentar** para revisar los datos vigentes antes de enviar.
4. Si la orden sigue **Por enviar** y el reorden automático está activo en tu plan y en esa sucursal, el aviso nocturno llega por los
   canales que tengas activados. Para recibirlo, necesitas acceso a inventario y permiso de compra en esa sucursal. Si ya no necesitas
   la compra, abre la orden y toca **Cancelar pedido**.
5. Si el servicio de correo rechaza el envío mientras la orden sigue **Enviada**, el folio vuelve a **Por enviar**. Abre el folio y revisa
   el correo en **Proveedores** antes de tocar **Enviar al proveedor**. Si ya tocaste **Marcar como Confirmada** antes del rechazo, la orden
   sigue **Confirmada**. Busca el folio en **Inventario > Pedidos** y abre la ficha. Si aparece «El correo quedó sin confirmación. Pide a
   soporte que compruebe este folio antes de volver a pedir la mercancía.», comparte el folio con soporte y espera su confirmación antes de
   hacer otro pedido.

Si el panel indica que cambió el nombre o el punto de reorden de un insumo, el proveedor todavía no recibe el correo. Toca
**Cancelar pedido**, abre **Inventario > Re-orden automático** y toca **Ejecutar ahora** para preparar una orden con los datos vigentes.
Si ves «Se rechazó un pedido de uno de estos insumos en los últimos 14 días», el borrador sigue **Por enviar** y el correo no sale.
Para rehacerlo, toca **Cancelar pedido** y después **Ejecutar ahora** en **Inventario > Re-orden automático**. El sistema omite los
insumos con un rechazo vigente.
Si ves «No se pudo ejecutar el reorden» o «Hay una corrida o un guardado en curso», vuelve a tocar **Ejecutar ahora** en esa pantalla.
Si el panel indica que existe otra orden abierta o que se repuso el insumo, revisa el inventario y cancela el borrador que ya no corresponde. Si el total supera el tope diario, el panel conserva la orden para que la revises. Si ves «El servicio de correo rechazó el acceso», el folio vuelve a **Por enviar**. Contacta a soporte antes de volver a enviarlo.

Si ves **Envío por comprobar**, comprueba el folio con el proveedor antes de volver a pedir. Si quieres cerrar esa orden, abre la ficha y
toca **Cancelar pedido**. El importe reservado se libera del tope diario. Si el proveedor recibió el correo, avísale directamente para
cancelar la compra. Un pedido cuyo envío ya se confirmó sigue contando para el tope de ese día aunque lo canceles en el panel, por el
mayor importe entre lo confirmado al proveedor y lo recibido, con IVA.

## Problemas frecuentes

Si una orden de compra no actualiza stock, revisa si fue recibida o sigue pendiente. Si un conteo no coincide, revisa fecha, usuario y movimientos posteriores. Si una transferencia no aparece, confirma sucursal y rango de fechas. Si rentabilidad muestra margen bajo, valida receta, costo de ingrediente y precio de venta antes de cambiar el producto.

## Cómo investigar diferencias

Empieza por historial y conteos antes de modificar cantidades. Después revisa órdenes recibidas, transferencias y recetas que descuentan ingredientes. Para rentabilidad, valida unidad de compra contra unidad de consumo; muchas diferencias nacen de gramos, piezas, litros o porciones mal convertidas.

Si un producto es rentable en papel pero no en operación, revisa modificadores, mermas, descuentos y promociones. La rentabilidad del menú depende tanto de costos como de cómo se vende el producto.

## Cuándo pedir ayuda

Escala a soporte si una orden recibida no mueve inventario, si un conteo guardado desaparece, si una transferencia muestra cantidades incorrectas o si rentabilidad calcula costos que no coinciden con recetas revisadas. Incluye ingrediente, producto, fecha, sucursal y captura del historial.
