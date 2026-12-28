---
title: Cobrar con tarjeta en la terminal Nexgo
description: Cobra una venta con tarjeta de crédito o débito en la terminal Nexgo, empezando en Pago rápido.
product: tpv
category: cobro
task: cobrar-con-tarjeta
deviceFamily: NEXGO
requiredPermissions:
  - payments:create
money: true
versionMin: 2.12.5
sourceRepo: avoqado-tpv
sourceRef: 031f14db2969606125a4a04c9f8f30bdd402a660
deviceTested: 2026-11-18
keywords:
  - pagar con tarjeta
  - cobrar con tarjeta
  - tarjeta de crédito
  - tarjeta de débito
  - angelpay
  - pago rápido
---

## Pasos

1. En el inicio, toca *Pago rápido*, escribe el monto en *Cantidad personalizada* y toca la palomita.
2. Si salen pantallas antes del pago (propina u otra), complétalas; la propina se salta con *Sin propina*. Antes de la versión 2.25.4 también sale la calificación, que se salta con *Saltar*.
3. En *Metodo de Pago*, si sale *Cuenta de cobro*, elige la cuenta; luego toca *Tarjeta*.
4. Mientras la terminal dice *No cierres esta pantalla*, el cliente presenta su tarjeta cuando se le pida.
5. Cuando el cobro pasa, se ve el recibo: toca *Nuevo Pago* para el siguiente cobro. Si sale «¿Cómo te atendimos?», el cliente puede calificar de 1 a 5 estrellas (desde la versión 2.25.4); es opcional y no detiene nada.

## Problemas frecuentes

- «¿Cómo te atendimos?» no sale si la caja ya se lo pregunta al cliente en su pantalla, ni al vender sólo un paquete.
- Si sale *Cobro sin confirmar*, no vuelvas a cobrar esa venta: puede que sí se haya cobrado.

## Sin internet

Puede salir «Sin conexión con el servidor.» con «Puedes cobrar en efectivo. Tarjeta y cripto vuelven cuando regrese la conexión.».
