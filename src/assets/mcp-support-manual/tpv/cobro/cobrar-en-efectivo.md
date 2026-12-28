---
title: Cobrar en efectivo en la terminal
description: Registra un cobro en efectivo en la terminal PAX o Nexgo, empezando en Pago rápido.
product: tpv
category: cobro
task: cobrar-en-efectivo
requiredPermissions:
  - payments:create
money: true
versionMin: 2.9.1
sourceRepo: avoqado-tpv
sourceRef: 031f14db2969606125a4a04c9f8f30bdd402a660
deviceTested: 2026-11-18
keywords:
  - pago en efectivo
  - cobrar en efectivo
  - efectivo
  - cash
  - pago rápido
  - terminal sin cuenta para tarjeta
---

## Pasos

1. En el inicio, toca *Pago rápido*, escribe el monto en *Cantidad personalizada* y toca la palomita.
2. Si salen pantallas antes del pago (propina u otra), complétalas; la propina se salta con *Sin propina*. Antes de la versión 2.25.4 también sale la calificación, que se salta con *Saltar*.
3. En *Método de pago*, toca *Efectivo*.
4. En *Confirmar pago en efectivo*, revisa el monto y toca *Confirmar*.
5. Cuando el cobro pasa, se ve el recibo: toca *Nuevo Pago* para el siguiente cobro. Si sale «¿Cómo te atendimos?», es opcional.

## Problemas frecuentes

- En las versiones más nuevas, en efectivo no se piden estrellas en la terminal: sólo cuando el cliente paga con tarjeta.
- Si tocaste *Efectivo* por error, en *Confirmar pago en efectivo* toca *Cancelar*.
- Si en una PAX *Tarjeta* sale apagada y abajo dice «Esta terminal no tiene cuenta para cobrar con tarjeta. Cobra en efectivo.», el efectivo se cobra igual: toca *Efectivo*. Para cobrar con tarjeta, escribe a Avoqado para que le asignen su cuenta de cobro. En versiones anteriores salía primero *Error en el Pago*.

## Sin internet

Si no hay conexión al registrar el cobro en efectivo y aun así se ve el recibo, el cobro quedó guardado en la terminal y se envía solo cuando vuelve la conexión.
