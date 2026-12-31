---
title: Cuando el cobro con terminal queda sin confirmar en el POS Windows
description: Qué hacer si, al cobrar una venta, el POS Windows no sabe si la terminal cobró la tarjeta, o avisa que la terminal está ocupada.
product: windows
category: cobro
task: cobro-sin-confirmar-en-la-terminal
requiredPermissions:
  - payments:create
money: true
deviceTested: 2026-12-30
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: 8c0e4c433c5a36804f44ee8ff1d0496e129a0d4a
keywords:
  - cobro sin confirmar
  - terminal ocupada
  - no sé si se cobró
  - no se cobró
  - cobrar dos veces
  - cobro pendiente
  - reintentar el cobro
  - la terminal no contesta
  - no me deja cobrar
  - ya se cobró con tarjeta
  - esta venta ya se cobró
  - revisando el cobro anterior
  - carrito guardado ya cobrado
  - no me deja restaurar el carrito
  - revisa la terminal
  - cobrar de todas formas
  - una venta se cobró dos veces
  - se cobró con tarjeta y en efectivo
---

## Antes de empezar

Si la terminal no contesta, espera sin cobrar de otra forma: el POS deja de esperar solo y avisa que no se confirmó; suele tardar cerca de un minuto. Si el banco aprueba ese cobro más tarde, Avoqado lo registra solo y le avisa al negocio. Si en cambio el POS pregunta si se cobró la venta, no la vuelvas a cobrar hasta saber qué pasó en la terminal.

## Pasos

1. Mira la pantalla de la terminal para ver si el cobro pasó.
2. Si la terminal dice aprobado, espera en esa pantalla: mientras se ve, el POS sigue preguntando solo.
3. Si la terminal no cobró, toca *No se cobró* y luego *Sí, no se cobró*; si lo acepta, ya puedes volver a cobrar.
4. Si sale «Pide a un gerente que ingrese su PIN», un gerente teclea su PIN para confirmarlo.
5. Si no puedes esperar, toca *Salir (queda pendiente)*: el cobro sigue sin confirmar; no lo cobres otra vez hasta saber si pasó.
6. Si dice «Terminal ocupada…», este cobro no se envió ni se cobró: espera a que termine o elige otra terminal; si aparece *Revisar ese cobro*, tócalo para ver el que la ocupa.

## Problemas frecuentes

- Desde la versión siguiente a la 2.25.87, si nadie contestó por la tarjeta sale *Revisa la terminal* con «Este cobro quedó sin confirmar. Si la terminal dice que se aprobó, no lo cobres otra vez.»: mira la terminal antes de tocar *Reintentar*. Si ahí dice que se aprobó, o arriba sale «Cobro aprobado de … por subir: no lo cobres otra vez», la tarjeta sí pasó y se registra sola al volver la conexión. En versiones anteriores decía «No se confirmó el cobro en 30 s…».
- Si al tocar *Cobrar* sale la ventana *Revisa la terminal* con «La tarjeta de … de esta venta quedó sin confirmar. Si la terminal dice que se aprobó, no la cobres otra vez.», el POS todavía no sabe si esa tarjeta pasó: mira la terminal. Si no se aprobó, toca *Cobrar de todas formas*; la ✕ te regresa al carrito sin cobrar. Si con esa ventana abierta la terminal registra el cobro, cambia sola a «Esta venta ya se cobró».
- Si la venta se cobró otra vez y la tarjeta sí había pasado, al dueño y a los gerentes les llega el aviso «Una venta se cobró dos veces», que dice los dos cobros con su folio: si el cliente pagó las dos veces, reembolsen del segundo lo que dice el aviso.
- Si sale un aviso que termina en «Puedes volver a cobrar. Si el banco lo aprueba tarde, se registra solo y te avisamos.», no consta que se cobró, pero el banco todavía puede aprobarlo. Si nadie pasó la tarjeta, o la terminal dijo que se rechazó o se canceló, toca *Reintentar*. Si el cliente sí la pasó y no sabes cómo terminó, no cobres otra vez, tampoco en efectivo, aunque no salga en *Pagos* de la terminal ni en *Ventas* (si tu puesto tiene «Ventas»): un gerente mira con el cliente, en la app de su banco, si le llegó el cargo. Si le llegó o sale aprobado, no cobres otra vez; si el cargo sale en su banco y en Avoqado no aparece, escribe *persona*. Si no le llegó, decide el gerente: el banco todavía puede aprobarlo después y, si salen los dos, hay que devolver uno. Si no pueden saberlo, escribe *persona* en este chat.
- Si la terminal dice «Sin conexión con Avoqado» o «Sin internet», o si *Pagos* no carga, no cobres otra vez, tampoco en efectivo: la tarjeta pudo pasar y ese cobro todavía no sube, así que no sale en ningún lado. Al volver la conexión puede tardar varios minutos en salir y las listas no se actualizan solas: toca *Reintentar* en *Pagos* y vuelve a entrar a *Ventas* (si tu puesto tiene «Ventas»). Si ya aparece cobrado, vacía el carrito (⋯ › *Vaciar carrito* › *Vaciar*): se queda lleno y, hasta la versión 2.25.87, *Cobrar* no avisa que ya se pagó. Que no aparezca no prueba que no se cobró: si el cliente pasó la tarjeta, haz lo del punto anterior.
- Si la terminal dice aprobado y pasan varios minutos sin que se registre, no lo cobres otra vez: una persona de soporte tiene que revisarlo.
- Si aparece *Cancelar la venta* y ya no la vas a cobrar, tócalo: pide cancelar el cobro y, si la venta se creó en ese cobro, también la venta, lo que pide además el permiso de cancelar ventas sin cobrar. Puede quedar pendiente o resultar cobrado: no la cobres otra vez mientras no conste, y si queda pendiente, una persona tiene que revisarla. Si consta que no se cobró, una mesa o una cuenta que ya existía sigue abierta; si la terminal sí cobró, ese pago se queda en la cuenta: queda pagada o con lo que falte.
- Si aparece «Esta venta tiene un cobro pendiente de confirmar.», otra terminal tampoco sirve: toca *Revisar ese cobro* si aparece.
- Si aparece «La terminal reporta este cobro sin terminar…» al confirmar, no lo cobres otra vez: espera a que la terminal termine y vuelve a intentarlo; si no termina, una persona tiene que revisarlo.
- Si al confirmar dice «Este cobro todavía no se puede declarar. Vuelve a consultar en un momento.», todavía no se sabe cómo terminó. Mira la terminal: si aún pide la tarjeta, termínalo o cancélalo ahí. Luego consulta otra vez.
- Si al elegir la terminal dice «Quedó un cobro de … sin confirmar … en otra venta. Si es esta misma venta, no la cobres otra vez.», puede ser la que acabas de dejar pendiente: a ésa también le dice «otra venta». Toca *Revisar* y no la cobres, tampoco en efectivo. Si dice «El cobro de … de otra venta SÍ pasó.», ése ya está pagado.
- Si aparece «Tu sesión se renovó. Vuelve a confirmar que no se cobró.», toca otra vez *No se cobró*.
- Si al tocar *Cobrar* sale «Revisando el cobro anterior…» («Esta venta ya se mandó a la terminal. Vemos si la tarjeta la pagó.»), espera hasta 5 segundos: el POS le pregunta a Avoqado si la tarjeta de esa venta sí cobró. Si cierras esa ventana, no se cobra y el carrito se queda como estaba. Con *Pagar después* también pregunta primero, hasta 5 segundos; si nadie sabe todavía si la tarjeta pasó, esa pantalla lo dice: mira la terminal antes de *Continuar*. Si esa ventana no sale, o se quita sola y te deja cobrar, no quiere decir que la tarjeta no pasó: no cobres, tampoco en efectivo, y revísalo en *Pagos* y en *Ventas* (si tu puesto tiene «Ventas»).
- Si sale «Cobro anterior» (hasta la versión 2.25.87, «Cobro anterior resuelto») con «El cobro anterior quedó sin confirmar. Si la terminal dice que se aprobó, no lo cobres otra vez…», nadie sabe todavía si pasó: mira la terminal. Si dice «El cobro anterior no se realizó…», no consta que se cobró: haz la misma revisión del primer punto antes de volver a cobrar.
- Si sale la ventana «Esta venta ya se cobró» con «Esta venta ya se cobró con tarjeta el … Búscala en Ventas y, si falta una parte, cóbrala en Más › Cuentas. Si agregaste productos después, vacía el carrito y vuelve a ponerlos.» (antes de la 2.25.88 dice «desde Pedidos»), la tarjeta sí pagó esa venta (el banco la aprobó tarde): no la cobres otra vez ni la dejes para después. Búscala en *Ventas* (si tu puesto tiene «Ventas»); si falta una parte, cóbrala desde *Más* › *Cuentas*. Para seguir vendiendo, vacía el carrito (⋯ › *Vaciar carrito* › *Vaciar*); antes de la 2.25.88, quitar los productos uno por uno no basta. En la pantalla de cobro sale sin *Reintentar*: toca *Volver al carrito*. Con *Pagar después* sale como «No se pudo diferir el pago» con ese mismo texto.
- Si en *Carritos guardados* un carrito dice «Ya se cobró con tarjeta el …: búscalo en Ventas.», la tarjeta sí pagó esa venta: *Restaurar* no la restaura y sale «No se puede restaurar» con «Este carrito ya se cobró con tarjeta el … Búscalo en Ventas. Si falta cobrar una parte, cóbrala en Más › Cuentas.». No la cobres otra vez. Una venta de *Pagar después* que esperaba su turno puede volver ahí con ese mismo aviso.

## Sin internet

- Si aparece «Sin conexión: la revisión necesita internet. No cobres esta venta otra vez hasta confirmarla.», la revisión y el *No se cobró* necesitan internet: vuelve a intentarlo con conexión y no cobres esa venta otra vez.
- Si aparece «Sin conexión: la revisión necesita internet; puedes cobrar en efectivo», fíjate si es la misma que dejaste con *Salir (queda pendiente)*: si lo es, no la cobres. Si la duda es de otra venta, no frena ésta, pero ésta sigue con sus propias reglas sin internet: por ejemplo, una cuenta de tarjetas de regalo se cobra cuando vuelva la conexión.
