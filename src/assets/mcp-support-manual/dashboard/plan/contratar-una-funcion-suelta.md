---
title: Comprar o cancelar una función suelta en el panel
description: En Configuración › Plan y facturación › Plan, «Funciones y promociones» vende funciones sin cambiar de plan y «Tus contratos» las cancela.
product: dashboard
category: plan
task: contratar-una-funcion-suelta
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
  - billing:subscriptions:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 28aabde39c1b87a8ce7658919c35eef43dc5cacf
browserTested: 2026-12-24
keywords:
  - función suelta
  - quiero sólo comisiones
  - cuánto cuesta una función suelta
  - no me sale abrir pago seguro
  - cancelé mi plan y me siguen cobrando una función
  - cancelar una función
  - comprar una función sin cambiar de plan
  - add-on
  - cancelar renovación
  - ver ofertas y funciones
---

## Antes de empezar

*Plan y facturación* sale en *Configuración* para el dueño, el administrador o un puesto al que el dueño le dio permiso de ver la facturación. Comprar y cancelar piden además permiso para gestionar suscripciones. Cada función se compra para la sucursal que tienes abierta y se cobra aparte de tu plan.

## Pasos

1. En *Configuración* › *Plan y facturación* › *Plan*, baja hasta *Funciones y promociones* y toca *Ver ofertas y funciones*. Cada función dice cuánto cuesta al mes, más IVA.
2. Marca las que quieres, hasta 8. Abajo sale el total con IVA: toca *Revisar cotización*.
3. Revisa *Total a pagar hoy*, marca *Acepto el cargo de hoy y las condiciones de renovación mostradas.* y toca *Aceptar condiciones y continuar al pago*.
4. Toca *Abrir pago seguro* y paga en la página segura de Stripe. De regreso en el panel, cuando diga «Tu compra está activa», toca *Continuar*.
5. Para dejar de pagar una, búscala en *Tus contratos*, toca *Cancelar renovación* y confirma con *Sí, cancelar la renovación*. La usas hasta el día que ya pagaste.

## Problemas frecuentes

- Si arriba del total dice «… incluye estas … y … funciones más, por … + IVA al mes.», ese plan ya trae todo lo que marcaste y puede salirte mejor. *Ver* con el nombre del plan cierra la compra, sin cobrarte, y te lleva a la tabla *Planes*.
- Si cerraste antes de pagar o no sale *Abrir pago seguro*, toca *Ver ofertas y funciones*: dice «Tu compra sigue en proceso». Toca *Volver a comprobar* y ahí sale *Abrir pago seguro*. Si ya no la quieres, toca *Cancelar este intento*.
- Si dejaste tu plan o quitaste la tarjeta y te siguen cobrando una función, es porque se cobra aparte: dejar el plan no la cancela. Cancela cada una en *Tus contratos*. La ventana de *Quitar tarjeta* te dice cuáles siguen: las que ya pagaste y están activas. Si contratas en el panel un plan que ya la trae, deja de cobrarse aparte.
- Si la función que buscas no sale en la lista, ya la tienes o no se vende aparte: revisa qué plan la trae en la tabla *Planes*.
- Si al revisar dice «… necesita …, y hoy la tienes sólo por un tiempo.», la otra función te la da tu prueba, una cortesía o un plan que no se renueva: quita de tu selección la que la necesita o elige un plan que traiga las dos. Si dice «… agrégalo con precio de lista o consérvalo.», marca también la que pide y el aviso se quita solo.
- Si *Ver ofertas y funciones* sale apagado y dice «Pide a tu administrador permiso para gestionar suscripciones.», pídeselo al dueño o al administrador.
- Si dice «La cotización venció. Solicita una nueva antes de aceptar.», no se cobró nada: toca *Volver a elegir*.
- Si dice «Pago recibido», no pagues otra vez: tus funciones se están activando. Si en unos minutos no cambia, pide que lo revise una persona del equipo de Avoqado.
- Si ya la compraste y no la ves funcionar, préndela o ajústala en *Configuración*: comprar da el acceso, no cambia sus ajustes ni los permisos de tu equipo.
- Si cancelaste una y la quieres otra vez, agrégala de nuevo cuando termine: en *Tus contratos* dice «Renovación cancelada · termina …» con el día.
