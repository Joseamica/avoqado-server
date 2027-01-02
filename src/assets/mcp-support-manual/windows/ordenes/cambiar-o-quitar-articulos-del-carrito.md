---
title: Cambiar o quitar productos del carrito en el POS Windows
description: Cambia la cantidad o la nota de un producto del carrito, quítalo o vacía el carrito antes de cobrar en el POS Windows.
product: windows
category: ordenes
task: cambiar-o-quitar-articulos-del-carrito
requiredPermissions: []
sourceRepo: avoqado-android
sourceRef: 69c84530dd1376677d4cae73487316fcbc66a754
keywords:
  - cambiar cantidad
  - quitar producto del carrito
  - borrar artículo
  - nota del artículo
  - vaciar carrito
  - editar la orden
  - dice que tiene tope de usos
  - no se puede poner en un vale
  - no hay existencia suficiente
  - no hay existencia libre suficiente
  - no se encontró el inventario
  - vale sin existencia
  - el inventario quedó en negativo
  - cobrar vale sin existencia
  - no me deja cobrar el vale
  - error en el pago con vales
  - quitar un combo
  - el combo sale en piezas
  - el combo sale con precios raros
  - quitar un producto del vale
  - quitar solo un producto del vale
  - bajar piezas de un vale
  - el cliente no quiso un producto del vale
  - se borró todo el vale
  - quitar el vale completo
  - quitar vale
  - eliminar artículo
  - anular artículos
  - lo que falta por cobrar no se quita
  - no me deja quitar el producto
  - ya tiene un cobro parcial
  - vaciar una venta con un pago
  - no me deja restaurar el carrito guardado
  - se salieron los vales del carrito
  - salieron los vales de la cuenta
  - el total de los vales bajó solo
  - el cobro de los vales venció
---

## Antes de empezar

En *Cobrar*, con productos en el carrito. Si la ventana está angosta, toca antes *Ver carrito*.

## Pasos

1. Toca el producto en el carrito.
2. Cambia la *Cantidad* con − y +.
3. Para una indicación (sin cebolla, para llevar), toca *Nota del producto* (en versiones anteriores, *Nota del artículo*), escríbela y toca *Guardar nota*.
4. Para quitarlo, toca *Quitar producto* (en versiones anteriores, *Eliminar artículo*), o arrastra su renglón hacia la izquierda.
5. Para quitar todo, toca el botón de tres puntos (*Mas opciones*) arriba del carrito, luego *Vaciar carrito* y *Vaciar*.

## Problemas frecuentes

- Un combo sale en un solo renglón: su nombre, su precio y debajo sus productos, sin precio. No se abre. Toca su bote de basura, o arrástralo hacia la izquierda, y toca *Quitar combo* para quitarlo completo. En versiones anteriores sale cada producto por separado, con su parte del precio (en un combo de $150, por ejemplo, $108.71 y $41.29): el total es el mismo, y al deslizar cualquiera se quita el combo completo. En la cuenta de una mesa y en *Cuentas* se lee igual.
- Un producto que llegó con un vale (con candado) no se edita como los demás. Tócalo, o arrástralo hacia la izquierda, y elige:
  - *Quitar sólo éste*: se va ese producto y los demás del vale se quedan.
  - Con − y +, *Dejar N piezas*: el cliente se lleva menos piezas de las que trae el vale. No sube a más de las que mandó el área; las que falten agrégalas a mano. No sale en lo vendido por peso ni en un producto con descuento: ésos se quitan completos.
  - *Quitar el vale completo*: se van todos sus productos, y ese vale se puede volver a escanear.
  - Si te equivocaste, toca *Deshacer* abajo de los productos antes de hacer otro cambio en la cuenta. Después ya no sale: un producto que quitaste no regresa aunque vuelvas a escanear el vale; agrégalo a mano.
  - Un vale de un solo producto y una pieza se quita sin preguntar. En *Atajos* › *Cancelar productos* se quita sólo lo que marcas.
  - El papel del vale y lo que ya se imprimió en el área no cambian: avísales tú. El ticket del cliente sale sólo con lo que se cobró.
  - Esto existe desde la versión 2.25.85. En una anterior, quitar un producto del vale quita el vale completo: quítalo y agrega a mano lo que el cliente sí se lleva, o actualiza la app.
- Si al quitar algo de un vale dice «No hay conexión con Avoqado y no pudimos confirmar el cambio. Revisa la cuenta e inténtalo otra vez.», espera a que vuelva el internet y hazlo otra vez: repetirlo no quita de más. Los vales necesitan internet.
- Si aparece «Salieron los vales de la cuenta», la venta estuvo abierta demasiado tiempo (normalmente, más de 30 minutos) y sus vales vencieron. No se cobró nada y lo demás sigue en el carrito: toca *Entendido* y vuelve a escanear los vales antes de cobrar. En la versión 2.25.87 y anteriores salían sin aviso: revisa que el total los incluya.
- Si al escanear un vale dice «El cobro de estos vales quedó abierto demasiado tiempo y venció…», toca *Entendido* y escanéalo otra vez.
- En un producto vendido por peso no sale *Cantidad*: quítalo y vuelve a pesarlo.
- Si aparece «No se puede vaciar», la venta de vales ya tiene un abono: cobra su saldo pendiente para terminarla.
- Si aparece «Esta venta ya tiene un cobro parcial: lo que falta por cobrar no se quita, sólo lo que agregaste después. Cobra su saldo pendiente.», ya se cobró una parte de esa venta: lo que falta no se quita ni se le baja la cantidad; lo que agregaste después, sí. Cobra lo que falta. En la versión 2.25.87 y anteriores sí se quitaba y la venta quedaba debiendo: revísala en *Más* › *Cuentas* y actualiza la app.
- Si al vaciar el carrito dice «Esta venta ya tiene un cobro parcial y faltan $…», cobra primero lo que falta. Si la vacías, queda debiendo en *Más* › *Cuentas* y desde ahí no se puede cobrar el resto: hazlo sólo si el cliente ya no lo va a pagar.
- Si al restaurar un carrito guardado dice «Esta venta ya tiene un cobro parcial: cobra primero su saldo pendiente y después restaura el carrito guardado.», termina de cobrar la venta que está en el carrito y luego toca *Restaurar* otra vez.
- Si aparece «El descuento «…» tiene tope de usos y no se puede poner en un vale: emite el vale sin ese descuento.» o «…no se puede usar en una venta con vales: quítalo de ese producto para cobrar.», quita del carrito el producto que lleva ese descuento y agrégalo otra vez sin él: un descuento con tope de usos no entra en una venta con vales.
- Una venta con vales se cobra aunque un producto marque 0 o menos en inventario: el inventario queda en negativo, como en cualquier venta. Pide a un encargado que registre la entrada cuando llegue la mercancía.
- Si al emitir un vale aparece «No hay existencia suficiente de "…". Disponible: …; requerida: ….», tu negocio aparta la existencia al emitir el vale: baja la cantidad, o pide a un encargado que registre la entrada en el inventario y vuelve a emitirlo.
- Si al cobrar una venta con vales aparece «No existe inventario para "…".», «No existe receta para "…".», «No se encontró inventario para "…".», «No se encontró uno de los inventarios de la orden.», «No se encontró el inventario apartado del vale.» o «Los lotes FIFO no cubren la reserva del vale.», esa venta no se puede cerrar todavía: a un producto de la venta le falta su inventario (o su receta) en el panel, por ejemplo porque se lo cambiaron o se lo quitaron después de emitir el vale. «Los lotes FIFO no cubren la reserva del vale.» también sale con un vale emitido antes de una actualización que apartó una cantidad tan chica de un insumo que quedó en cero, aunque nadie haya tocado el panel.
  - Si salió al confirmar el cobro de una venta sin abonos, no se registró ningún pago y nada llegó a la terminal. Si ya tienes el efectivo en la mano, no quedó registrado: devuélveselo al cliente mientras corriges. Quita el producto que se agregó en la caja (o su extra) y vuelve a cobrar; si pide volver a escanear el vale, escanéalo otra vez.
  - La ventana dice «Error en el pago», pero no se cobró nada. Si tocas «Cancelar», el vale sale del carrito: vuelve a escanearlo después de corregir.
  - Si en cambio la ventana dice «Este cobro sigue en confirmación. No vuelvas a cobrar; revisa el estado del pago.», la tarjeta del cliente pudo cobrarse: no cobres otra vez ni le pidas otro pago. Pide a un encargado que revise ese pago antes de volver a cobrar la venta; si no se resuelve, escríbenos.
  - Si es un producto del vale (su renglón no se puede editar), pide a un encargado que revise en el panel el inventario o la receta de ese producto y vuelve a cobrar.
  - Si el inventario de ese producto está bien y el aviso sigue saliendo con ese vale (por ejemplo, «Los lotes FIFO no cubren la reserva del vale.» de un vale viejo), escríbenos.
  - Si la venta ya tenía un abono, lo ya cobrado sigue registrado: no lo cobres otra vez. Cobra sólo el saldo cuando el encargado lo corrija.
  - Si el cliente ya había pagado por fuera («Ya pagó de otra forma»), ese pago no quedó registrado: regístralo otra vez después de corregir.
