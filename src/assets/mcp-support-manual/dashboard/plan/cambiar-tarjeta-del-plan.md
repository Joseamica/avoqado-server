---
title: Actualizar el método de pago del plan en el panel
description: En Configuración › Plan y facturación › Plan, Actualizar método de pago te lleva a la página de pagos de tu plan.
product: dashboard
category: plan
task: cambiar-tarjeta-del-plan
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
  - billing:subscriptions:manage
  - billing:payment-methods:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 87ede37ee0511d7aa7d160a897ffdacd0f0bff51
browserTested: 2026-12-21
keywords:
  - cambiar tarjeta
  - poner mi tarjeta
  - no he puesto tarjeta
  - no pudimos cobrar tu plan
  - pago pendiente
  - tarjeta vencida
  - plan suspendido
  - pagué con otra tarjeta y sigue fallando
  - cuántos días tengo para pagar
  - no me deja cambiar la tarjeta
  - actualizar método de pago
  - actualizar método de pago apagado
  - eliminar la tarjeta del plan
  - con ésta se paga tu plan
  - usar ésta para mi plan
---

## Antes de empezar

*Plan y facturación* sale en *Configuración* para el dueño, el administrador o un puesto al que el dueño le dio permiso de ver la facturación. *Actualizar método de pago* pide además los permisos «Gestionar Suscripciones» y «Gestionar Métodos de Pago»: sin los dos sale apagado y debajo dice «Para poner o cambiar la tarjeta del plan necesitas los permisos «Gestionar Suscripciones» y «Gestionar Métodos de Pago». Pídeselos al dueño o a tu administrador.». Se dan en *Configuración* › *Roles y permisos*, en *Facturación y Suscripciones*.

## Pasos

1. En *Configuración* › *Plan y facturación* › *Plan*, toca *Actualizar método de pago*: el panel te lleva a la página de pagos del plan.
2. Si ahí sale una factura pendiente, págala con la tarjeta que quieras. Tu plan vuelve en cuanto queda pagada.

## Problemas frecuentes

- Si estás en tu prueba gratis y no has puesto tarjeta, en *Plan* sale *Poner mi tarjeta*, en el recuadro *Tu selección*: ahí dice cuánto se cobrará y qué día, y el botón te lleva a la página segura de Stripe. Antes de ese día no se cobra nada. Si no la pones, ese día pasas a Gratis: no se cobra ni se borra nada.
- Si junto a tu plan dice «No pudimos cobrar tu plan…» o «Tu pago está pendiente…», el cobro del plan falló: toca *Actualizar método de pago* y paga la factura pendiente. Poner otra tarjeta sin pagar la factura no reactiva el plan.
- Cuando falla el cobro sigues con tu plan 7 días (4 si acababa de terminar tu prueba gratis). Si no se paga, el plan se suspende y, 7 días después, se cancela. Pagando antes, vuelve solo.
- La tarjeta con la que pagas la factura pendiente se queda para los siguientes cobros del plan.
- *Actualizar método de pago* no sale en Gratis, en un plan de cortesía, en un negocio fundador ni junto a *Cancelar renovación*.
- En la pestaña *Métodos de pago*, la tarjeta con la que se cobra tu plan dice «Con ésta se paga tu plan». Agregar otra no siempre lo cambia: para pagar con otra, toca en ella *Establecer como Predeterminado* o, si ya es la predeterminada, *Usar ésta para mi plan*. Eso no paga lo pendiente: para eso usa *Actualizar método de pago*. Si ninguna trae la marca, quizá tu plan no se cobra con una tarjeta guardada o no pudimos comprobarlo.
- Si tocas *Eliminar* en la tarjeta de tu plan, el panel te avisa qué pasaría: con cuál otra se cobrará, o que no habrá con qué cobrarlo (sin el día si tu pago está pendiente). Si no hay otra, sale *Elegir otra*, que no cambia nada: regresas a tus tarjetas o, si es la única, se abre *Agregar Método de Pago*. Si además la guardaste para cuando termine tu prueba o tu cortesía, en su lugar sale *Cambiarla en «Tu plan»*. *Eliminar de todas formas* sí la borra.
