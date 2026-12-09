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
  - no le llegó el pedido al proveedor
  - el reorden automático no pidió un insumo
  - bajo la orden mínima del proveedor
  - cómo pongo la orden mínima de un proveedor
  - el total de la orden queda bajo la orden mínima
  - reenviar pedido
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
   Si **Por enviar** no carga, toca **Reintentar** en esa lista o abre el folio desde el aviso del reorden.
2. Si el panel pide iniciar sesión, usa tu cuenta con permiso para gestionar el inventario de esa sucursal.
3. Revisa el proveedor, su correo, la dirección de entrega, las cantidades y el **Total con IVA**. Toca **Enviar al proveedor** para confirmar.
   Si el botón está apagado y ves «El reorden automático está apagado», actívalo en **Inventario > Re-orden automático**. Si el aviso
   dice que el reorden automático no está incluido en tu plan actual, revisa **Tu plan**. Si el panel avisa que no pudo actualizar
   la lista, toca **Reintentar** para revisar los datos vigentes antes de enviar.
4. Si la orden sigue **Por enviar** y el reorden automático está activo en tu plan y en esa sucursal, el aviso nocturno llega por los
   canales que tengas activados. Para recibirlo, necesitas acceso a inventario y permiso de compra en esa sucursal. Si ya no necesitas
   la compra, abre la orden y toca **Cancelar pedido**.
5. Al confirmar, la orden queda **Enviada** y su **Total con IVA** cuenta para el tope del día. En la ficha verás **Enviando correo…**
   y después **Correo enviado** o un aviso del correo. Si el panel dice que no pudo confirmar si salió, pregúntale al proveedor si
   ya lo recibió. Si la dirección fue rechazada o falta, corrígela en **Proveedores** y vuelve a la ficha.
6. Si **no le llegó el pedido al proveedor**, en **Inventario > Pedidos** abre la compra y toca **Reenviar correo**. Lee el aviso y
   confirma con **Reenviar correo**. Puedes hacerlo incluso si la ficha dice **Correo enviado**. Se envía el mismo folio y resumen.
   Si el proveedor ya lo recibió, le llegará otra vez. El reenvío requiere permiso para editar pedidos y está disponible mientras la
   compra siga **Enviada** y sin recepción, en una sucursal real y con correo del proveedor.
   Si ves «No pudimos confirmar si el reenvío salió.», toca **Reintentar** en esa misma ventana. Si ese intento ya salió,
   el proveedor no recibirá otro correo por el reintento. Cerrar la ventana y confirmar de nuevo cuenta como otro reenvío.
   Si ves «Esta orden no tiene un resumen de compra que se pueda reenviar», verifica el folio con el proveedor.

Si el panel indica que cambió el nombre o el punto de reorden de un insumo, el proveedor todavía no recibe el correo. Toca
**Cancelar pedido**, abre **Inventario > Re-orden automático** y toca **Ejecutar ahora** para preparar una orden con los datos vigentes.
Si ves «Se rechazó un pedido de uno de estos insumos en los últimos 14 días», el borrador sigue **Por enviar** y el correo no sale.
Para rehacerlo, toca **Cancelar pedido** y después **Ejecutar ahora** en **Inventario > Re-orden automático**. El sistema omite los
insumos con un rechazo vigente.
Si ves «No se pudo ejecutar el reorden» o «Hay una corrida o un guardado en curso», vuelve a tocar **Ejecutar ahora** en esa pantalla.
Si el panel indica que existe otra orden abierta o que se repuso el insumo, revisa el inventario y cancela el borrador que ya no
corresponde. Si el total supera el tope diario, el panel conserva la orden para que la revises.

Si un insumo bajo no aparece en **Por enviar**, abre **Inventario > Re-orden automático** y revisa **Esto se re-ordenaría hoy**.
Si debajo del insumo dice «Bajo la orden mínima de» y el nombre del proveedor, el pedido completo a ese proveedor todavía no llega
a la **Orden Mínima** que tiene en **Inventario > Proveedores**. El aviso indica cuánto falta. El sistema no sube las cantidades:
vuelve a revisar en cada corrida y prepara la orden cuando el pedido alcance ese mínimo. Al tocar **Ejecutar ahora**, el aviso
también dice cuántos insumos no se pidieron por esta razón.

Si el aviso de **Ejecutar ahora** dice que un insumo no se pidió porque «no cabe en el tope de gasto diario», el pedido pasa del
**Tope de gasto diario (MXN)** de esa pantalla. Cuando el proveedor tiene **Orden Mínima**, su pedido entra completo o no entra:
el sistema no lo parte para ajustarlo al tope. Sube el tope y toca **Guardar**, o haz esa compra manual.

Para poner, cambiar o quitar la orden mínima de un proveedor, abre **Inventario > Proveedores**, toca el lápiz del proveedor
(**Editar Proveedor**), escribe la cantidad en **Orden Mínima (MXN, con IVA)** y toca **Guardar**. Déjala vacía para quitarla. Si no
ves el lápiz, pídele a tu administrador el permiso para editar inventario. Al crear un proveedor nuevo el campo también aparece. Una
compra manual a ese proveedor por menos de esa cantidad tampoco se puede crear: el panel avisa «El total de la orden queda bajo la
Orden Mínima de este proveedor». Si necesitas el insumo antes de juntar el mínimo, agrega más producto a la compra o baja o quita la
**Orden Mínima** del proveedor.

El resultado del correo sólo cambia el aviso del correo. Para cancelar la compra, abre el pedido y toca **Cancelar pedido**.
Si cancelas una automática confirmada, el diálogo dice «Si el proveedor ya recibió este pedido, avísale que lo cancelaste.» y
«Su importe sigue contando para el tope del día en que se confirmó.» Cada día tiene su propio tope. También puedes hacer una compra manual.

## Problemas frecuentes

Si una orden de compra no actualiza stock, revisa si fue recibida o sigue pendiente. Si un conteo no coincide, revisa fecha, usuario y movimientos posteriores. Si una transferencia no aparece, confirma sucursal y rango de fechas. Si rentabilidad muestra margen bajo, valida receta, costo de ingrediente y precio de venta antes de cambiar el producto.

## Cómo investigar diferencias

Empieza por historial y conteos antes de modificar cantidades. Después revisa órdenes recibidas, transferencias y recetas que descuentan ingredientes. Para rentabilidad, valida unidad de compra contra unidad de consumo; muchas diferencias nacen de gramos, piezas, litros o porciones mal convertidas.

Si un producto es rentable en papel pero no en operación, revisa modificadores, mermas, descuentos y promociones. La rentabilidad del menú depende tanto de costos como de cómo se vende el producto.

## Cuándo pedir ayuda

Escala a soporte si una orden recibida no mueve inventario, si un conteo guardado desaparece, si una transferencia muestra cantidades incorrectas o si rentabilidad calcula costos que no coinciden con recetas revisadas. Incluye ingrediente, producto, fecha, sucursal y captura del historial.
