---
title: Marcar que un pedido ya salió en la pantalla de cocina en el POS Android
description: Quita una comanda de la pantalla de cocina cuando ya salió y regrésala si te equivocaste, en el POS Android.
product: android
category: cocina
task: marcar-comanda-lista
requiredPermissions:
  - orders:read
  - orders:update
featureCode: KITCHEN_DISPLAY
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - marcar comanda lista
  - como marco que ya salio
  - ya salio el pedido
  - quitar un pedido de la pantalla de cocina
  - comanda lista
  - terminar una comanda
  - borrar comandas de la pantalla
  - marque listo por error
  - regresar una comanda
  - limpiar la pantalla de cocina
  - boton listo en cocina
  - desaparecio la comanda
  - pantalla de cocina llena
---

## Antes de empezar

Toca *Listo* en la comanda y se quita de la pantalla. Si te equivocas, la regresas desde *Recientes*. Marcarla no cobra ni cierra la cuenta.

## Pasos

1. En el aparato de la cocina, entra a *Más* › *Pantalla de cocina*.
2. Cuando la comanda salga completa, toca *Listo*. Desaparece de la pantalla al momento.
3. Si en lugar de *Listo* cada producto tiene su botón, es una cuenta con tiempos: marca cada uno con *Marcar listo*.
4. En esa misma cuenta, para quitarla de un toque usa *Terminar comanda* y confirma con *Terminar*. También da por listo lo que todavía espera su tiempo.
5. Si marcaste una por error, toca *Recientes*, búscala y toca *Deshacer*. Guarda lo de la última hora.

## Problemas frecuentes

- La pantalla está llena de comandas viejas: *Marcar todas listas* quita las que traen el botón *Listo*. Primero pregunta cuántas son.
- «Nada se marcó como listo en la última hora.»: ya pasó más de una hora y no se puede regresar. Busca lo que llevaba en la cuenta.
- «La comanda cambió. Revisa el tablero.»: agregaron o quitaron algo mientras la terminabas. Léela otra vez antes de marcarla.
- *Terminar comanda* sale en gris con «Espera a que se sincronice»: faltan avances por subir. Espera unos segundos.
- No ves *Pantalla de cocina* en *Más*: tu puesto no la tiene. Pídesela al dueño o administrador.
- En un pedido de Uber Eats o Rappi, *Listo* también le avisa a la app que ya está preparado: no lo toques antes.

## Sin internet

*Listo* funciona y se sincroniza después. *Recientes*, *Deshacer* y *Terminar comanda* necesitan internet: «Sin conexión: márcala producto por producto o espera a que regrese la red».
