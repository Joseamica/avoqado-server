---
title: Avisar a la cocina de una alergia o dejar una nota en la cuenta de una mesa en el POS Windows
description: Escribe la alergia o la ocasión en «Nombre y notas» de la mesa: sale en cada comanda y en la pantalla de cocina, y avisa si la cambias.
product: windows
category: mesas
task: notas-y-alergias-de-la-mesa
requiredPermissions:
  - orders:update
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: 762bc1de8ebc26c09a4c1c7a1fa4cb5dae2e0ef5
keywords:
  - alergia
  - cliente alérgico
  - alérgico a la nuez
  - nota para la cocina
  - la nota no le llega a la cocina
  - la cocina no ve las notas de la mesa
  - mandar un mensaje a la cocina
  - avisar a cocina
  - notas de la cuenta
  - nombre y notas
  - ponerle nombre a la cuenta
  - cumpleaños en la mesa
  - cambió la nota
---

## Antes de empezar

Es en la cuenta de una mesa abierta desde *Mesas*, en la pestaña *Acciones*. La nota es de toda la cuenta; para un solo platillo («sin cebolla»), usa la nota de ese producto. Guardarla pide el permiso de editar órdenes y poder cambiar esa mesa.

## Pasos

1. En *Mesas*, toca la mesa para abrir su cuenta.
2. Abre la pestaña *Acciones* y, en *Detalles*, toca *Nombre y notas*.
3. Escribe en *Notas (alergias, ocasión...)*, por ejemplo «alérgico a la nuez». Si quieres, ponle también *Nombre de la cuenta*.
4. Toca *Guardar*.
5. Envía la ronda como siempre: la nota sale arriba de los platillos en cada comanda impresa y en la pantalla de cocina.

## Problemas frecuentes

- La escribí después de mandar la orden: a cada estación le sale una hoja «CAMBIÓ LA NOTA» con la nota nueva; si la estación sólo tiene pantalla, su hoja sale en la impresora de respaldo. En la pantalla de cocina la nota cambia sola y suena. Si la borras, la hoja dice «SE QUITÓ LA NOTA».
- La nota no sale en la comanda: esa caja tiene una versión anterior a la 2.25.88. Actualízala y, mientras, avísale a la cocina de palabra.
- La pantalla de cocina no enseña la nota: esa tablet tiene una versión anterior. Actualízala.
- La comanda dice «NOTA: SIN CONFIRMAR. Pregunta al mesero si hay alergias»: liberaste el producto desde *Más* › *Servicio y entregas* y ese aparato no pudo leer la cuenta. Pregúntale al mesero antes de prepararlo.
- La comanda salió tarde porque la impresora estaba apagada: dice «ATRASADA», la hora en que se pidió y la nota de ese momento. Si después cambiaste la nota, vale la de la hoja «CAMBIÓ LA NOTA», que trae su hora aunque salga antes.
- Lo que escribas ahí lo lee la cocina: no pongas apuntes privados del cliente.
- Al separar la cuenta, la comanda que ya estaba en la pantalla de cocina dice las notas de las dos cuentas.
- Una alergia es delicada: además de escribirla, confírmala de palabra con la cocina.

## Sin internet

- La nota se guarda en el aparato y sale en las comandas que imprimas, también en la hoja «CAMBIÓ LA NOTA». Al volver la red sube sola.
- En una pantalla de cocina, lo que mandes sin internet lleva la nota. Una comanda que ya estaba en la pantalla cambia hasta que vuelve el internet: avísale de palabra.
