---
title: Mandar el cobro a la terminal en el POS Windows
description: Manda el cobro de una venta del POS Windows a una terminal conectada para que el cliente pague ahí.
product: windows
category: cobro
task: cobrar-con-terminal
requiredPermissions:
  - payments:create
money: true
sourceRepo: avoqado-android
sourceRef: b0243e9a0b15204991e59d5b6e55528a9628e128
deviceTested: 2026-11-18
keywords:
  - cobrar con terminal
  - mandar a la terminal
  - pagar con tarjeta
  - tarjeta
  - terminal
  - seleccionar terminal
  - método de pago
  - un precio de la cuenta cambió
  - el total cambió al cobrar
---

## Pasos

1. En *Cobrar*, con los productos en la venta, toca *Cobrar* con el total; si la ventana está angosta, primero toca *Ver carrito*.
2. Si salen pantallas antes del pago (*¿Algo más?*, *¿Cómo fue tu experiencia?* o *Propina*), complétalas o sáltalas con *No, gracias*, *Omitir* o *Sin propina*.
3. Toca *Cobrar con terminal*.
4. En *Seleccionar terminal*, toca la terminal donde va a pagar el cliente.
5. En la terminal, si pide elegir la cuenta de cobro, elígela, y si sale *Forma de pago*, toca *Tarjeta*. Mientras el POS dice *Esperando respuesta de la terminal*, el cobro sigue ahí; cuando pasa, toca *Venta nueva*.

## Problemas frecuentes

- En versiones anteriores de la terminal, *Forma de pago* se llama *Método de pago*.
- Si dice «No hay terminales conectadas», toca *Reintentar*. Desde la 2.25.88 el POS las busca solo durante 5 minutos: en cuanto una se conecta, ya puedes tocar *Cobrar con terminal*. Si pasa más tiempo, toca *Reintentar*.
- Si dice «Terminal ocupada…» y tocas *Revisar ese cobro* para ver el de otra venta, desde la 2.25.88 regresas a *Seleccionar terminal* de la tuya (si ese cobro sigue sin confirmar, con *Volver a esta venta*). Cóbrala ahí o, si ya no la quieres, toca *Cancelar*. Antes se cerraba y tu venta quedaba por cobrar en *Pedidos*.
- «Un precio de la cuenta cambió. El total es $120.00. No se cobró nada.» (desde la 2.25.88): un precio de la venta cambió con la venta ya armada (por ejemplo, terminó el cupón). El paquete o 2x1 que ya estaba en la venta conserva su precio hasta 3 días. A la terminal no le llegó nada. Dile al cliente el total nuevo y toca otra vez *Cobrar con terminal*: se cobra esa misma venta, una sola vez. Si ya no la quiere, ciérralo con la ✕: esa venta se cancela. Para dividirla, ciérralo y vuelve a tocar *Cobrar*.
- Si esta computadora tiene prendido *El cliente elige propina y calificación* y la pantalla del cliente está en un segundo monitor, el cliente elige la propina en su pantalla; para seguir sin eso, a los 8 segundos sale *Continuar sin propina*. Desde la 2.25.88 las estrellas salen ya pagado y no detienen la venta; antes salían aquí, con *Continuar sin calificación*.

## Sin internet

Si en *Seleccionar terminal* sale «Sin conexión: el cobro con tarjeta necesita internet. Cobra en efectivo o espera a que vuelva la red.», cobra en efectivo o espera a que vuelva la conexión.
