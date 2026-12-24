---
title: Actualizar el método de pago del plan en el panel
description: En Configuración › Plan y facturación › Plan: Actualizar método de pago, para tu plan; y Pagar, si no se cobró una función que compraste aparte.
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
sourceRef: 5d497406963747f31c2f2f836f64d4c3c2e02fc9
browserTested: 2026-12-24
keywords:
  - cambiar tarjeta
  - no he puesto tarjeta
  - no pudimos cobrar tu plan
  - pago pendiente
  - tarjeta vencida
  - plan suspendido
  - pagué con otra tarjeta y sigue fallando
  - cuántos días tengo para pagar
  - se apagó una función
  - mi factura dice anulado
  - no me deja cambiar la tarjeta
  - poner mi tarjeta
  - dónde pago la renovación
  - se me apagó una función que pago aparte
  - me llegó un correo de que no pudieron cobrar
  - quiero pagar con otra tarjeta
  - no pudimos cobrar tu tarjeta
  - ya no me sale reintentar pago
  - actualizar método de pago
  - actualizar método de pago apagado
  - eliminar la tarjeta del plan
  - con ésta se paga tu plan
  - usar ésta para mi plan
---

## Antes de empezar

*Plan y facturación* sale en *Configuración* para el dueño, el administrador o un puesto con permiso de ver la facturación. *Actualizar método de pago* pide además los permisos «Gestionar Suscripciones» y «Gestionar Métodos de Pago»: sin los dos sale apagado, con un aviso debajo: pídeselos al dueño o a tu administrador. Se dan en *Configuración* › *Roles y permisos*, en *Facturación y Suscripciones*.

## Pasos

1. En *Configuración* › *Plan y facturación* › *Plan*, toca *Actualizar método de pago*: el panel te lleva a la página de pagos del plan.
2. Si ahí sale una factura pendiente, págala con la tarjeta que quieras. Tu plan vuelve en cuanto queda pagada.

## Problemas frecuentes

- Si estás en tu prueba gratis y no has puesto tarjeta, en *Plan* sale *Poner mi tarjeta*, en el recuadro *Tu selección*: ahí dice cuánto se cobrará y qué día, y el botón te lleva a la página segura de Stripe. Antes de ese día no se cobra nada. Si no la pones, ese día pasas a Gratis: no se cobra ni se borra nada.
- Si junto a tu plan dice «No pudimos cobrar tu plan…» o «Tu pago está pendiente…», el cobro del plan falló: toca *Actualizar método de pago* y paga la factura pendiente. Poner otra tarjeta sin pagar la factura no reactiva el plan.
- Cuando falla el cobro sigues con tu plan 7 días (4 si acababa de terminar tu prueba gratis). Si no se paga, el plan se suspende y, 7 días después, se cancela. Pagando antes, vuelve solo.
- La tarjeta con la que pagas la factura pendiente se queda para los siguientes cobros del plan.
- Si el banco rechaza la renovación de una función que compraste aparte, la conservas 3 días más y llega el correo «No pudimos cobrar tu tarjeta». En *Plan*, baja a *Tus contratos*: ahí dice hasta qué día la tienes. Toca *Pagar* (el día de la renovación puede tardar una hora en salir) y paga en la página que se abre; esa tarjeta se queda para los meses siguientes de esa compra. Si ya dice «Mientras tanto, está apagada.», al pagar se vuelve a prender. Si dice «Contrato terminado», ya no se puede pagar: en la pestaña *Facturas* ese cobro sale «Anulado», sin *Reintentar Pago*, y ya no se debe. Para volver a usarla, cómprala otra vez en *Ver ofertas y funciones*.
- *Actualizar método de pago* no sale en Gratis, en un plan de cortesía, en un negocio fundador ni junto a *Cancelar renovación*.
- En la pestaña *Métodos de pago*, la tarjeta con la que se cobra tu plan dice «Con ésta se paga tu plan». Agregar otra no siempre lo cambia: para pagar con otra, toca en ella *Establecer como Predeterminado* o, si ya es la predeterminada, *Usar ésta para mi plan*. Eso no paga lo pendiente: para eso usa *Actualizar método de pago*. Si ninguna trae la marca, quizá tu plan no se cobra con una tarjeta guardada o no pudimos comprobarlo.
- Si tocas *Eliminar* en la tarjeta de tu plan, el panel te avisa qué pasaría: con cuál otra se cobrará, o que no habrá con qué cobrarlo (sin el día si tu pago está pendiente). Si no hay otra, sale *Elegir otra*, que no cambia nada: regresas a tus tarjetas o, si es la única, se abre *Agregar Método de Pago*. Si además la guardaste para cuando termine tu prueba o tu cortesía, en su lugar sale *Cambiarla en «Tu plan»*. *Eliminar de todas formas* sí la borra.
