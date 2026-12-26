---
title: Guardar, cambiar o quitar la tarjeta de tu plan y pagar lo pendiente en el panel
description: En Configuración › Plan y facturación › Plan salen Guardar tarjeta, Cambiar tarjeta, Quitar tarjeta, Paga 12 meses y, si un cobro falló, Pagar ahora.
product: dashboard
category: plan
task: tarjeta-del-plan
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
  - billing:subscriptions:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 760e4284efbf9b064bb0812462f35cb34c6a14c5
browserTested: 2026-12-22
keywords:
  - guardar tarjeta
  - cambiar tarjeta
  - correo de que falta una tarjeta
  - quitar tarjeta
  - ya no quiero que me cobren
  - que no se renueve solo
  - no pudimos cobrar tu tarjeta
  - no se hizo el cobro de tu plan
  - pagar ahora
  - paga 12 meses
  - pagar por año
  - cuántos días tengo para pagar
  - no supimos si tu tarjeta quedó guardada
---

## Antes de empezar

Estos botones salen en *Tu plan* si contrataste en la tabla *Planes* o si tu prueba o tu cortesía dice *Guardar tarjeta*, y piden permiso para gestionar suscripciones. Si ves *Poner mi tarjeta*, *Cancelar plan* o *Actualizar método de pago*, sigue la guía «Actualizar el método de pago del plan en el panel».

## Pasos

1. Entra a *Configuración* › *Plan y facturación* › *Plan*. Arriba, en *Tu plan*, sale lo que puedes hacer hoy.
2. Para que tu plan siga solo, toca *Guardar tarjeta*. La ventana dice cuánto se cobrará, qué día y cada cuánto. Escribe la tarjeta y toca *Guardar tarjeta*: hoy no se cobra nada.
3. Para usar otra tarjeta, toca *Cambiar tarjeta* y escribe la nueva. Si te lleva a *Métodos de pago*, toca *Agregar Método de Pago*, escríbela y luego *Establecer como Predeterminado* o *Usar ésta para mi plan*.
4. Para que ya no se cobre solo, toca *Quitar tarjeta* y confirma. Si no debes nada, la ventana dice hasta qué día sigues con tu plan, y te avisamos por correo 7 días antes, un día antes y ese mismo día.
5. Para pagar un año, toca *Paga 12 meses*: la ventana dice cuánto y desde cuándo.

## Problemas frecuentes

- Si dice «No pudimos cobrar tu tarjeta el … Tienes hasta el …» o «No se hizo el cobro de tu plan del … Tienes hasta el …», toca *Pagar ahora*, otra vez *Pagar ahora* en la ventana y luego *Abrir la página de pago*: es la página segura de Stripe y ahí puedes pagar con otra tarjeta. La tarjeta con la que pagues se queda para los siguientes cobros. Hasta esa fecha conservas tu plan; si no se paga, pasas a Gratis y no se borra nada. Si con ese aviso no sale *Pagar ahora*, vuelve a entrar en unos minutos.
- *Cambiar tarjeta* te lleva a *Métodos de pago* cuando tu plan ya se pagó con tarjeta: al tocar *Establecer como Predeterminado* o *Usar ésta para mi plan* en una, el siguiente cobro sale de ésa.
- Si te llegó el correo «Falta una tarjeta para renovar tu plan», no hay con qué cobrarlo: antes del día que dice, toca *Cambiar tarjeta* y, en *Métodos de pago*, *Agregar Método de Pago*. Si la nueva no dice «Con ésta se paga tu plan», toca en ella *Establecer como Predeterminado*.
- Si sale *Pagar con tarjeta* en lugar de *Guardar tarjeta*, los días de tu plan ya terminaron: se cobra hoy.
- Quitar la tarjeta no corta el plan ese día. Al terminar tus días tienes 3 más para pagar o elegir qué funciones conservar; después pasas a Gratis. Las funciones que compraste aparte se siguen cobrando: cancélalas en *Tus contratos* › *Cancelar renovación*.
- Si dice «No supimos si tu tarjeta quedó guardada», toca *Volver a revisar* antes de escribirla otra vez.
- Si dice «No pudimos cargar el formulario de la tarjeta», revisa tu conexión y vuelve a intentarlo; un bloqueador de anuncios también lo impide.
- Si no ves los botones, tu usuario no tiene permiso para gestionar suscripciones: pídeselo al dueño o al administrador. Si sólo falta *Cambiar tarjeta*, con el plan ya pagado hace falta además el permiso «Gestionar Métodos de Pago».
