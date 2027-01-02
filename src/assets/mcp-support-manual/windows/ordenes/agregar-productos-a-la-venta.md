---
title: Agregar productos a la venta en el POS Windows
description: Agrega productos al carrito tocándolos, buscándolos o escaneando su código, con sus opciones, en el POS Windows.
product: windows
category: ordenes
task: agregar-productos-a-la-venta
requiredPermissions:
  - menu:read
versionMin: 2.25.4
sourceRepo: avoqado-android
sourceRef: 0f709a764fa83ba30921b3656b5b021e7bd3bdd8
keywords:
  - la pistola no lee los códigos
  - agregar producto
  - tomar la orden
  - vender un producto
  - buscar producto
  - escanear código de barras
  - lector de códigos
  - modificadores
  - repetir la misma opción
  - dos de la misma
  - no me deja poner dos iguales
  - no me deja marcar otro extra
  - opciones del producto
  - nota a una opción
  - sin cebolla solo al consomé
  - observación por parte del paquete
  - nota del modificador
  - producto nuevo no aparece
  - precio no se actualiza
  - menú del aparato
  - vender por kilo
  - báscula
  - pesar
---

## Antes de empezar

Se hace en *Cobrar*. Los productos se cargan con el permiso de ver el menú; sin él, sólo salen los que esta computadora ya tenía guardados.

## Pasos

1. En *Cobrar*, toca la pestaña *Todos los productos* y toca el producto.
2. Para buscarlo, toca *Buscar*, escribe su nombre y toca el resultado.
3. Para usar su código de barras, toca el botón *Escanear código de barras* y léelo con un lector USB, o escríbelo y toca *Consultar código* (en Windows no se usa la cámara).
4. Si el producto tiene opciones, elígelas y toca *Agregar al carrito*; los grupos que dicen *Requerido* no se pueden dejar vacíos.
   Si un grupo trae *−* y *+* en cada opción, la misma opción se puede elegir varias veces (por ejemplo, 2 de cochinita y 1 de papa): toca *+* las veces que la quieras y *−* para quitar una. Cada vez cuenta para el *Requerido* y se cobra a su precio; el *+* se apaga al llegar al máximo del grupo o al tope de esa opción.
   Para una indicación de una sola parte (por ejemplo, «sin cebolla» sólo al consomé del paquete), toca *+ Nota* debajo de esa opción ya elegida, escríbela y toca *Guardar nota*. Sale en la cocina y en la comanda debajo de esa parte; si la opción va varias veces, la nota es para todas. Para cambiarla, toca la nota; *Eliminar* la quita. Para todo el producto usa *Nota del producto* (en versiones anteriores, *Nota del artículo*).
5. Si el producto dice cuántas variantes tiene, tócalo, elige una opción de cada grupo y toca *Agregar al carrito*.
6. Si se vende por peso, ponlo en la báscula o escribe el *Peso (kg)* (con báscula, toca antes *Capturar manualmente*), y toca *Agregar*.

## Problemas frecuentes

- Si una opción no deja repetirse (casilla en vez de *−* y *+*), el grupo no tiene prendido «Se puede repetir la misma opción»: se prende en el panel, en el grupo de modificadores. En el iPad todavía se elige cada opción una vez.
- Si una casilla sale apagada, ya marcaste el máximo del grupo (dice «Hasta 2» bajo su nombre): quita una para poner otra. El máximo se cambia en el panel. En versiones anteriores dejaba marcar de más.
- Si faltan modificadores obligatorios, al tocar *Agregar al carrito* aparece arriba «Falta elegir: …». En variantes, debajo del botón aparece «Elige una opción de cada grupo para agregar.»
- Si sale «Falta elegir: …» aunque ya elegiste todo lo que ese grupo ofrece, el grupo pide elegir más veces de las que sus opciones permiten: quien administra el menú le baja el mínimo o le agrega opciones en el panel (en el grupo de modificadores). El panel y la tablet ya no dejan guardar un grupo así: al intentarlo sale «La caja no podría vender los productos con este grupo: pide elegir 2 y con estas opciones sólo se pueden elegir 1. Agrega opciones o baja el mínimo.»
- Si al escanear sale «Producto no encontrado», ese código no está en el catálogo cargado en esta computadora: toca el botón *Actualizar productos* (junto a *Buscar*) y vuelve a escanear.
- Si la pistola de códigos no agrega nada, revisa que no esté abierto *Clientes* ni *Crear producto* encima de la venta (ahí la pistola escribe en esa ventana y no agrega): ciérralo y vuelve a disparar. Con un aviso encima, como «Producto sin existencias», sí agrega. Con el cursor en *Buscar* sí agrega y lo escrito se queda (hasta la 2.25.81 lo escribía en la búsqueda: actualiza el POS). Un código de 4 o 5 letras sí se queda escrito en *Buscar*: toca el producto en los resultados.
- En ese aviso, *Crear nuevo* sólo sale si tu puesto puede dar de alta productos (desde la 2.25.67). Si no, el aviso dice «No existe un producto con el código … Pídele a quien administra el negocio que lo dé de alta.» y sólo tiene *Entendido*. En versiones anteriores *Crear nuevo* sale siempre y, sin ese permiso, al guardar el producto sale un aviso de permiso.
- Si un producto que diste de alta o cambiaste en el panel no sale, o sale con su precio de antes, toca *Actualizar productos* antes de agregarlo.
- Si aparece *Todo ▸*, tócalo para ver el catálogo sin el filtro del menú, o busca el producto con *Buscar*.
