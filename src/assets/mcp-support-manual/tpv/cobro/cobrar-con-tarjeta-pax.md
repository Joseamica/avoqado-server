---
title: Cobrar con tarjeta en la terminal PAX
description: Cobra una venta con tarjeta de crédito o débito en la terminal PAX, empezando en Pago rápido.
product: tpv
category: cobro
task: cobrar-con-tarjeta
deviceFamily: PAX
requiredPermissions:
  - payments:create
money: true
versionMin: 2.7.1
sourceRepo: avoqado-tpv
sourceRef: 031f14db2969606125a4a04c9f8f30bdd402a660
deviceTested: 2026-11-18
keywords:
  - pagar con tarjeta
  - cobrar con tarjeta
  - tarjeta de crédito
  - tarjeta de débito
  - pago rápido
---

## Pasos

1. En el inicio, toca *Pago rápido*, escribe el monto en *Cantidad personalizada* y toca la palomita.
2. Si salen pantallas antes del pago (propina u otra), complétalas; la propina se salta con *Sin propina*. Antes de la versión 2.25.4 también sale la calificación, que se salta con *Saltar*.
3. Si sale *Cuenta de cobro*, elige la cuenta; luego, en *Método de pago*, toca *Tarjeta*.
4. Si sale *Seleccione su promocion* o *Elige tu promoción*, toca *Pago directo* o *Meses sin intereses* y el plazo. Si sólo acepta meses, no toques *Pago directo*; si no sale la opción, no acerquen ni inserten la tarjeta.
5. Cuando diga *Acerca o inserta la tarjeta*, el cliente acerca o inserta su tarjeta. Si pide *Ingrese su PIN*, el cliente lo teclea en la terminal.
6. Cuando el cobro pasa, se ve el recibo: toca *Nuevo pago* para el siguiente cobro. Si sale «¿Cómo te atendimos?», el cliente puede calificar de 1 a 5 estrellas (desde la versión 2.25.4); es opcional y no detiene nada.

## Problemas frecuentes

- «¿Cómo te atendimos?» no sale si la caja ya se lo pregunta al cliente en su pantalla, ni al vender sólo un paquete.
- Si *Tarjeta* sale apagada y abajo dice «Esta terminal no tiene cuenta para cobrar con tarjeta. Cobra en efectivo.», la terminal todavía no tiene una cuenta de cobro: cobra en efectivo y escribe a Avoqado para que se la asignen.

## Sin internet

Sin conexión, *Tarjeta* sale apagada y abajo dice «Necesita internet. Cobra en efectivo; la venta se guarda en la terminal.»: toca *Efectivo*. Si la conexión se cae justo al tocar *Tarjeta* y sale «Sin conexión a internet.» con «¿Cobrar en efectivo?», toca *Cobrar en Efectivo*.
