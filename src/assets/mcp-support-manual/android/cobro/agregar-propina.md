---
title: Agregar propina al cobrar en el POS Android
description: Agrega la propina de la venta al cobrar en el POS Android, con un porcentaje sugerido o con otra cantidad.
product: android
category: cobro
task: agregar-propina
requiredPermissions:
  - payments:create
money: true
sourceRepo: avoqado-android
sourceRef: 601f639b619743d702646233be9f8ab21b8330e6
deviceTested: 2026-12-24
keywords:
  - propina
  - dejar propina
  - porcentaje de propina
  - otra cantidad
  - sin propina
  - no se registró la propina
  - se borró la propina
  - forma de pago sin propina
  - se quitó la propina al dividir
  - la última persona pagó toda la propina
  - la propina sale sobre toda la cuenta al dividir
---

## Antes de empezar

La pantalla *Propina* sale al cobrar sólo si el negocio tiene prendido *Pedir propina*.

Estos pasos son para el carrito de *Cobrar*. En *Mesas*, abre la cuenta y toca *Pagar*. Si ya estás en la pantalla de pago y ves *+ Agregar propina*, puedes ponerla ahí mientras quede saldo.

## Pasos

1. En *Cobrar*, con los productos en la venta, toca *Cobrar* con el total; en el teléfono, primero toca *Ver carrito*.
2. Si sale *¿Algo más?*, toca *No, gracias* para seguir, o marca una sugerencia y toca *Continuar*: si sigue disponible, se agrega a la venta; si no, el cobro sigue sin ella.
3. Si sale *¿Cómo fue tu experiencia?* (antes de la 2.25.88), elige las estrellas y toca *Continuar*, o toca *Omitir*.
4. En *Propina*, toca un porcentaje (debajo dice cuánto es) u *Otra cantidad* y mira el símbolo: con % tecleas porcentaje; con $, centavos ($20.00 es 2000). El botón de al lado cambia el símbolo y borra lo escrito.
5. Toca *Continuar* con el nuevo total, o toca *Sin propina*.
6. Cobra como siempre en *Efectivo* o con *Cobrar con terminal*: el total ya trae la propina.

## Problemas frecuentes

- En *Propina*, *Continuar* se prende hasta que eliges un porcentaje o escribes una cantidad.
- Si el cliente dejó propina y en *Ya pagó de otra forma* eliges una forma de pago que no la lleva, sale «Esta forma de pago no lleva propina». *Elegir otra forma* la conserva; *Registrar … sin propina* la quita.
- En pesos, revisa el monto que sale antes de *Continuar*: 20 es $0.20.
- Si este aparato tiene prendido *El cliente elige propina y calificación* y una pantalla del cliente que se puede tocar, la propina la da el cliente en su pantalla: el POS dice «El cliente está eligiendo propina». Para seguir sin eso, a los 8 segundos sale *Continuar sin propina*.
- Desde la 2.25.88 las estrellas salen ya pagado, en la pantalla del cliente, y no detienen la venta. Antes salían primero; si el cliente tarda, a los 8 segundos sale *Continuar sin calificación*.
- En una mesa, desde la 2.25.87, si ya elegiste propina y divides en *Partes iguales* o *Monto personalizado*, sale «Al dividir se quita la propina de $… que ya estaba elegida.»: cada persona elige la suya con *+ Agregar propina* antes de pagar. Con una versión anterior no se quita y la acaba pagando la última persona: toca *Propina ✎*, elige *Sin propina* y luego divide.
- En una mesa que se paga por partes, desde la 2.25.88, el porcentaje sale de lo que paga cada persona y abajo de *Propina* dice «Porcentajes sobre $…». Con una versión anterior, a partir de la segunda persona sale sobre toda la cuenta: si no va con lo que paga, usa *Otra cantidad*.
- Si una sola persona paga una mesa en dos formas (una parte en efectivo y otra con tarjeta), el porcentaje sigue siendo sobre toda la cuenta.
- Si en una mesa sale «Ya se cobró una parte de esta cuenta: se quitó la propina anterior de $…», otra persona u otra caja cobró una parte después de elegirla. Si quien paga sí quiere dejar propina, toca *+ Agregar propina*.
- Sin internet, una mesa que ya traía propina no la vuelve a preguntar: se suma sola. Si sale «La cuenta bajó: se quitó la propina anterior de $…», ya falta menos que cuando la elegiste: agrégala otra vez con *+ Agregar propina* al volver la conexión.
- Si al volver el internet sale «La cuenta cambió: ahora faltan $…», otra caja agregó, quitó o cobró algo mientras tanto. El total en pantalla ya es el correcto.
