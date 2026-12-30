---
title: Quitar a tus meseros el permiso de cancelar en el panel
description: Quítale a un puesto (mesero, cajero…) el permiso de cancelar cuentas, anular productos, dar cortesías o reembolsar, y deja que un gerente lo autorice.
product: dashboard
category: equipo
task: quitar-un-permiso-a-un-puesto
requiredPermissions:
  - settings:manage
browserTested: 2026-12-30
sourceRepo: avoqado-web-dashboard
sourceRef: 680ca4ca190ae36d82312b12a98d99ec8bc74ce9
keywords:
  - como le quito a los meseros que puedan cancelar cosas
  - que los meseros no puedan cancelar
  - quitar un permiso a un puesto
  - que no puedan borrar productos de la cuenta
  - que el cajero no pueda reembolsar
  - que no den cortesías sin permiso
  - que pida el pin del gerente para cancelar
  - bloquear cancelaciones
  - los meseros borran productos
  - cancelan cuentas y se quedan el dinero
  - quitar permisos a un empleado
  - que no puedan cancelar reservaciones
  - anular con autorización
  - que nadie cancele sin mí
---

## Antes de empezar

Sí: apagas esa casilla en el puesto y le aplica a todas las personas con ese puesto en esta sucursal. La pantalla sólo le abre al dueño o a un administrador. De fábrica, el mesero sí puede cancelar cuentas que nadie ha cobrado, pero no quitar productos ya enviados a cocina.

## Pasos

1. En la barra lateral, abre *Configuración* › *Roles y permisos* y toca el puesto, por ejemplo el de mesero.
2. En *Buscar permisos...* escribe *cancelar* y, a la izquierda, toca *Órdenes*: ahí salen las casillas.
3. Apaga la que quieras quitar: *Cancelar cuentas sin cobrar*, *Cancelar productos de una cuenta* o *Cancelar pedidos*.
4. ¿También cortesías, reembolsos o reservaciones? Busca y apaga *Dar cortesía a una cuenta*, *Realizar reembolsos* o *Cancelar reservaciones*.
5. Toca *Guardar Cambios*. Sale «Permisos Actualizados».

## Que un gerente lo autorice con su PIN

Viene apagado: sin esto, a quien no tiene el permiso simplemente no le deja. Préndelo en *Configuración* › *Información de la sucursal*, en *PIN de gerente* (se guarda solo). Desde ahí, en las operaciones que lo admiten (por ejemplo, un retiro de efectivo o cancelar una cuenta), el punto de venta pide el PIN de un gerente y lo permite sólo esa vez.

El PIN no sustituye todos los permisos: en otras funciones, si quitas el permiso, la opción deja de salir. Por ejemplo, sin el de ver reportes ya no aparece *Informes* en la tableta.

## Problemas frecuentes

- ¿Siguen quitando productos antes de mandarlos a cocina? Eso no es una cancelación y no lleva permiso: el producto todavía no se había enviado.
- ¿Sale «También se apagará …»? Esa otra casilla necesita la que estás quitando: si estás de acuerdo, confirma; si no, cancela.
- ¿Sale «Recarga la página: los permisos cambiaron desde que la abriste.»? Alguien más los cambió: recarga y vuelve a hacerlo.
- ¿Se te pasó la mano? *Revertir a Predeterminados* regresa el puesto a como venía de fábrica. Te pide confirmar y no se puede deshacer.
- ¿A una persona no le cambió nada? En *RH* › *Personas*, toca sus tres puntos › *Editar*: si en *Conjunto de Permisos* tiene uno, manda ése y no el de su rol. Cambia ese conjunto.
- ¿Es sólo para una persona, no para todo el puesto? En *RH* › *Personas*, toca sus tres puntos › *Editar* y cámbiale el *Rol*, o elígele un *Conjunto de Permisos*. El campo *Puesto* no cambia permisos.
