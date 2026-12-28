---
title: Abrir una mesa y mandar la orden a cocina en el POS Windows
description: Abre una mesa libre, agrega los productos y envía la ronda a cocina desde Mesas en el POS Windows.
product: windows
category: mesas
task: abrir-mesa-y-ordenar
requiredPermissions:
  - orders:create
featureCode: TABLE_SERVICE
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 399be377279175997842c2b5526ab391ba98821d
keywords:
  - la ronda se quedó por sincronizar
  - la ronda quedó en otra cuenta
  - abrir mesa
  - tomar la orden
  - mandar a cocina
  - enviar comanda
  - agregar productos a la mesa
  - la pistola no agrega a la mesa
  - escanear en la mesa
  - lector de códigos en mesas
  - cambié un precio y la mesa sigue abierta
  - revisa el precio
  - bajó de precio
  - ronda
  - vender por kilo en la mesa
  - producto por peso en mesas
  - no me pide el peso
  - falta el peso de
---

## Antes de empezar

*Mesas* sale cuando esta computadora está en el modo *Mesas*; si el plan no incluye el servicio de mesas, al entrar dice «Esta función es parte del plan …». Abrir una mesa libre pide además el permiso de editar mesas.

## Pasos

1. En *Mesas*, toca una mesa libre.
2. Ajusta los *Comensales* con − y + y toca *Abrir mesa y ordenar*, o toca *Sin comensales*.
3. Toca los productos; si tienen opciones, elígelas y toca *Agregar al carrito*; si van por kilo, escribe el *Peso* o usa la báscula y toca *Agregar*. En versiones nuevas, también con la pistola de códigos.
4. Toca *Enviar* para mandar la ronda a cocina. Si la ventana está angosta, toca antes *Ver cuenta* (en versiones anteriores, *Ver cheque*).
5. Toca *Guardar* para regresar a *Mesas*.
6. Para otra ronda, toca la mesa ocupada, agrega los productos y vuelve a tocar *Enviar*.

## Problemas frecuentes

- *Pagar* no responde mientras haya productos sin enviar: toca primero *Enviar*.
- Con la ventana angosta, a qué tiempo entra lo que tocas (*Inmediato*, primer tiempo, segundo tiempo…) se elige abajo del menú, y la lupa de arriba busca un producto. En versiones anteriores hay que entrar a la cuenta para cambiar el tiempo.
- Cambiaron un precio en el panel con la mesa abierta: lo que ya enviaste no cambia. Lo que estaba sin enviar, o guardado sin internet, se cobra al más bajo de los dos precios: el que mostraba la computadora o el nuevo. Si sale «Revisa el precio» («… bajó de precio: ahora cuesta $…»), la cuenta ya quedó con ese precio. En versiones anteriores del POS se cobra el precio nuevo: actualízalo.
- Si al salir aparece «Productos sin enviar» (antes «Artículos sin enviar»), *Descartar y salir* borra lo que no enviaste; para conservarlo, cierra el aviso y toca *Enviar*.
- La pistola de códigos no agrega a la mesa: toca *Acciones* › *Escanear* y vuelve a disparar. Si así sí entra, el POS es de una versión anterior: actualízalo. Tampoco agrega si el cobro u otra ventana está encima: ciérrala y vuelve a disparar (con un aviso encima, como «marcaba 0», sí agrega). Con el cursor en *Buscar* sí agrega y lo escrito se queda (hasta la 2.25.81 lo escribía en la búsqueda: actualiza el POS). Un código de 4 o 5 letras sí se queda escrito en *Buscar*: toca el producto en los resultados.
- Si al disparar aparece «Producto no encontrado», ese código no está guardado en ningún producto.
- Una mesa reservada no se abre aquí: se abre al marcar la llegada en su reservación.
- Un producto por kilo no pide el peso y *Enviar* falla: el POS es de una versión anterior; actualízalo.
- «Falta el peso de …»: ese producto quedó guardado sin kilos. Quítalo, agrégalo otra vez y pésalo.
- *Repetir* no copia los kilos: pide el peso de cada pieza («Pieza 1 de 2»). Si dice «cambia la pieza de la báscula», quita la anterior y pon la siguiente. La X salta esa pieza.
- Si aparece «… está atendiendo esta mesa en otro dispositivo», otro aparato ya tiene esa mesa: aquí no se abre.
- Si aparece «Mesa de … — solo lectura», la mesa es de otro mesero: pídele a él que agregue los productos. Para cobrarla, ve la guía «Pagar una mesa con varias formas de pago».

## Sin internet

- Sin conexión la mesa se abre igual en la computadora, salvo que otro aparato ya la tenga (el aviso de «otro dispositivo» de arriba).
- Si aparece «Sin conexión — ronda guardada; se sincronizará sola» o «No se pudo confirmar la ronda — se guardó; se reintentará sola», la ronda quedó guardada en la computadora y se manda sola: no la vuelvas a capturar.
- «La ronda quedó en la cuenta #…. Ábrela desde el plano.»: mientras no había conexión, otra caja juntó, separó o cobró la cuenta, y la ronda quedó entera en esa otra cuenta. Ábrela desde *Mesas*; no la vuelvas a capturar.
- «La ronda ya está guardada, pero ya no está en esta cuenta: otra caja la movió o la anuló.»: la ronda sí subió, pero otra caja la pasó a otra cuenta o la anuló. Ya no dice *Por sincronizar* ni se cobra en esta cuenta; búscala en las otras cuentas de la mesa.
- En versiones anteriores, esa ronda puede quedarse *Por sincronizar* aunque ya subió: no la vuelvas a capturar; revisa las otras cuentas de la mesa.
