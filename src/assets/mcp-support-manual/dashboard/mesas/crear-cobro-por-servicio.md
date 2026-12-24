---
title: Dar de alta un cobro por servicio en el panel
description: Crea el descorche, el servicio para grupos o el cargo por pastel que el personal agrega a una mesa, o haz que se ponga solo según las personas.
product: dashboard
category: mesas
task: crear-cobro-por-servicio
requiredPermissions:
  - service-charges:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 27ec5058e9454e4563514d2254631a801e656c85
browserTested: 2026-12-23
keywords:
  - cobro por servicio
  - cargo por servicio
  - descorche
  - servicio para grupos
  - propina automática por grupo
  - cobrar el pastel
  - no hay más cobros configurados
  - apagar el cobro por servicio
  - no se puso solo el servicio
  - facturar cuenta con servicio
---

## Antes de empezar

Es para los negocios que tienen incluido el servicio de mesas. Para verlos necesitas permiso para ver los cobros por servicio, y para crearlos o cambiarlos, permiso para administrarlos. El valor ya lleva el IVA incluido. Avísalo en tu carta y antes de servir.

## Pasos

1. En *Configuración* › *Cobros por servicio*, toca *Nuevo cobro*.
2. Escribe el *Nombre* y elige el *Tipo*: *Porcentaje de la cuenta* o *Monto fijo en pesos*. Pon el valor.
3. Para que el personal lo agregue a mano, deja apagado *Se pone solo*. Para que se agregue según la mesa, préndelo y escribe *Desde cuántas personas*.
4. Toca *Guardar*: sale «Cobro por servicio creado». El personal ya lo encuentra en la cuenta de una mesa, en la tablet, la computadora o la terminal.
5. Para cambiarlo, toca el lápiz. Para dejar de usarlo, apágalo con su interruptor: no se borra, y puedes prenderlo otra vez.

## Problemas frecuentes

- No se puso solo: sólo cuenta para las cuentas que se abren después de guardarlo, con el número de personas que pusiste o más. Revisa cuántas personas tiene la mesa. También puede ser que alguien lo quitó: en esa cuenta ya no vuelve solo, pero se puede agregar a mano.
- Lo cambiaste o lo apagaste y una mesa sigue igual: las cuentas que ya están abiertas no cambian. Si hace falta, quítalo ahí mismo.
- Dos cobros que se ponen solos se suman: con uno desde 6 personas y otro desde 12, una mesa de 12 lleva los dos. Si quieres uno solo, apaga el otro.
- El porcentaje es un número entero entre 1 y 100, sin decimales.
- «La propina es voluntaria y va aparte …»: el nombre dice «propina». La propina la deja el cliente al pagar; aquí escribe el servicio que cobras, por ejemplo «Servicio de grupo».
- «Ya tienes un cobro por servicio encendido que se llama …»: usa otro nombre, o cambia el que ya tienes.
- «Alguien más cambió este cobro mientras lo editabas. …»: revisa cómo quedó y vuelve a intentarlo.
- «No pudimos confirmar si se guardó»: se cortó la conexión. Mira si ya sale en la lista antes de crearlo otra vez.
- El cliente pide factura: la cuenta se factura como siempre y el cobro sale en su propio renglón, con el 16 % de IVA incluido. Si la cuenta trae productos al 8 % de IVA (frontera), Avoqado todavía no la factura: el contador del negocio la hace.

## Sin internet

- Mientras no hay internet no se pone solo. Cuando vuelva la conexión, el mesero revisa la cuenta antes de cobrar y, si falta, lo agrega. Si la mesa se cobra antes de que vuelva, sale sin ese cobro.
