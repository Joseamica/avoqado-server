---
title: Eliminar un cliente o un grupo de clientes
description: Quita a un cliente de tu lista desde Clientes o desde su ficha, o borra un grupo de clientes sin borrar a sus integrantes.
product: dashboard
category: clientes
featureCode: AVOQADO_CUSTOMERS
dashboardRoutes:
  - customers
  - customers/:customerId
  - customers/groups
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-18
sourceRepo: avoqado-web-dashboard
sourceRef: 501e37072a13f5ed8f22e3d650f2598d3d8820b6
relatedArticles:
  - gestionar-clientes
keywords:
  - eliminar cliente
  - borrar cliente
  - cliente duplicado
  - quitar cliente de la lista
  - no me deja eliminar al cliente
  - el cliente eliminado sigue apareciendo
  - eliminar grupo de clientes
  - borrar grupo
---

## Antes de empezar

Eliminar un cliente pide el permiso de eliminar clientes; eliminar un grupo, el de eliminar grupos y el de ver grupos (sin éste, la lista de grupos no carga). De fábrica, los dos los tienen el gerente, el administrador y el dueño. Sin el permiso, **Eliminar** no aparece.

Antes de eliminar a un cliente repetido, revisa cuál de los dos tiene el historial, los puntos o el saldo que quieres conservar: el cliente que elimines deja de aparecer en tu lista, en la búsqueda y en la caja, y desde el panel no se puede deshacer.

Al eliminarlo, su teléfono y su correo quedan libres: si regresa, se registra como cliente nuevo, sin sus puntos ni sus sellos. Sus ventas y pagos se quedan en tus reportes.

No se puede eliminar a un cliente que todavía tiene algo pendiente: saldo a favor, un paquete con clases o servicios por usar, una cuenta abierta o por cobrar, una reserva o cita por venir, o un lugar en la lista de espera.

Eliminar un grupo no elimina a sus clientes: sólo los saca de ese grupo.

## Pasos

1. Para eliminar un cliente desde la lista, abre **Clientes > Todos los Clientes**, toca **⋯** en su renglón y toca **Eliminar**.
2. Si ya estás en su ficha, toca **Eliminar** arriba, junto a **Editar**.
3. En **Eliminar cliente** lee lo que pasa y lo que pierde (sus puntos, sellos y premios por canjear), marca **He leído y entiendo lo que pasa al eliminar a este cliente.** y toca **Eliminar cliente**. Sale «Cliente eliminado exitosamente».
4. Para eliminar un grupo, abre **Clientes > Grupos de Clientes**, toca **⋯** en su renglón y toca **Eliminar**.
5. En **Eliminar Grupo**, confirma con **Eliminar Grupo**. Sale «Grupo de clientes eliminado exitosamente».

## Problemas frecuentes

- **Sale «Todavía no puedes eliminar a…»:** el cliente tiene algo pendiente y la ventana dice qué. Resuélvelo primero (que use o se le devuelva su saldo o su paquete, cobra o cancela su cuenta, cancela o termina su reserva, quítalo de la lista de espera) y vuelve a intentarlo.
- **Me equivoqué de cliente:** desde el panel no se recupera. Si regresa, dalo de alta otra vez con su teléfono o correo; sus puntos y sellos no vuelven.
- **Abro la liga de un cliente eliminado:** su ficha dice «Este cliente fue eliminado» y ya no se puede editar.
- **Tengo dos fichas del mismo cliente:** hoy no hay un botón para juntarlas. Decide cuál conservas y elimina la otra.
- **El grupo tenía clientes:** siguen en tu lista, ya sin ese grupo. Si un descuento era sólo para ese grupo, revísalo en **Clientes > Promociones > Descuentos**.
- **No sale Eliminar:** te falta el permiso. Pídeselo a quien administra el negocio.
