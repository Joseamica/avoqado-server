---
title: Asignar un grupo al cliente o crearlo desde su formulario
description: Al dar de alta o editar un cliente, elige su grupo o crea uno nuevo ahí mismo sin salir del formulario.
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
lastVerified: 2026-12-31
sourceRepo: avoqado-web-dashboard
sourceRef: aec30ae72949a0bb90936272ca376fbbc79dacf9
relatedArticles:
  - gestionar-clientes
  - eliminar-cliente-o-grupo
keywords:
  - asignar grupo a un cliente
  - crear grupo desde el cliente
  - grupo de cliente
  - meter un cliente a un grupo
  - cliente vip
  - segmento de clientes
  - mi cajera no puede meter a un cliente al grupo
---

## Antes de empezar

El campo **Grupo de Cliente** está en el formulario con el que das de alta (**Nuevo Cliente**) o editas (**Editar**) a un cliente. Dar de alta pide el permiso de crear clientes; editar, el de editarlos.

Poner, cambiar o quitar el grupo pide además **Editar grupos de clientes**. Para que la lista traiga los grupos necesitas **Ver grupos de clientes**, y crear uno nuevo desde ahí pide **Crear grupos de clientes**. De fábrica los tres los tienen el gerente, el administrador y el dueño. Un cliente va en un solo grupo a la vez.

Los grupos sirven, por ejemplo, para que un descuento aplique sólo a ese grupo de clientes.

## Pasos

1. En **Clientes > Todos los Clientes**, toca **Nuevo Cliente**, o toca **⋯ > Editar** en el renglón del cliente.
2. En **Grupo de Cliente**, abre la lista y elige el grupo. Para dejarlo sin grupo, elige **Sin Grupo**.
3. Si el grupo no existe, al final de la lista toca **Nuevo Grupo de Clientes**.
4. Escribe el **Nombre del Grupo**, si quieres la **Descripción**, elige el **Color** y toca **Crear Grupo**. Sale «Grupo de clientes creado exitosamente» y el grupo queda elegido en el formulario.
5. Termina el formulario y toca **Crear Cliente** (o **Guardar Cambios** si lo editabas) para que el cliente quede en ese grupo.

## Problemas frecuentes

- **«No tienes permiso para poner a un cliente en un grupo. Pídeselo a un gerente.»** (o «… para sacar a un cliente de su grupo …»): a tu puesto le falta **Editar grupos de clientes**. No se guardó nada: deja el grupo como estaba y guarda otra vez lo demás.
- **Mi cajera no puede meter a un cliente al grupo:** el dueño o un administrador abre **Configuración > Roles y permisos**, elige su puesto y en **Grupos de Clientes** marca **Ver grupos de clientes** y **Editar grupos de clientes**. Para cambiar a un cliente que ya existe, también **Editar información de clientes**.
- **El botón Crear Grupo está apagado:** escribe el nombre del grupo.
- **Creé el grupo pero el cliente no quedó en él:** falta guardar el formulario del cliente. El grupo ya existe: búscalo en la lista y guarda.
- **Si al crear el grupo sale un error**, no lo crees otra vez sin revisar: puede que ya exista. Búscalo en **Clientes > Grupos de Clientes**.
- **Para meter o sacar varios clientes de un grupo a la vez**, edita el grupo en **Clientes > Grupos de Clientes**.
