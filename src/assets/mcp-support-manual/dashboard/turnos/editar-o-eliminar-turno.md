---
title: Editar los totales o eliminar un corte de caja en el panel
description: Corrige el subtotal y la propina que guarda un corte, o elimina un corte cerrado y con su caja cerrada, desde Ventas › Cortes de caja.
product: dashboard
category: turnos
task: editar-o-eliminar-turno
requiredPermissions:
  - shifts:read
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 152d895b45f752d57ebc0d25656cb698422e66aa
browserTested: 2026-11-12
keywords:
  - editar turno
  - borrar turno
  - eliminar turno
  - corregir turno
  - turno mal cerrado
  - editar corte
  - eliminar corte
  - turnos de caja
---

## Antes de empezar

Editar pide permiso para editar cortes de caja; eliminar, permiso para eliminar cortes de caja (por omisión, administrador o dueño). Editar cambia el subtotal y la propina que guarda el corte, no sus pagos. Eliminar no se deshace.

## Pasos

1. En *Ventas* › *Cortes de caja*, busca el corte. En su fila, el lápiz es para editar y el bote de basura para eliminar.
2. Para editar, cambia *Subtotal* y *Propina Total*, revisa el *Total* y toca *Guardar*. Si sale «Actualizado exitosamente», ya quedó.
3. Dentro del corte también puedes tocar *Editar*: los mismos dos campos salen en *Resumen Financiero* y se guardan con *Guardar*.
4. Para eliminar, en «Confirmar Eliminación» toca *Eliminar*. Si sale «Eliminado exitosamente», el corte ya no está.

## Problemas frecuentes

- Un corte abierto, que se está cerrando o con la caja abierta no se puede eliminar. Si sale «Error al eliminar», no lo vuelvas a eliminar: pudo quedar eliminado en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
- Al eliminar un corte, sus ventas y pagos no se borran: se quedan sin corte.
- Para corregir sólo el efectivo contado de un corte, usa *Corregir conteo* dentro del corte, no *Editar*.
