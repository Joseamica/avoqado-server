---
title: Agregar o editar un cliente en el panel
description: Da de alta un cliente con su nombre y su correo o teléfono, o cambia sus datos, desde Clientes en el panel.
product: dashboard
category: clientes
task: agregar-o-editar-cliente
requiredPermissions:
  - customers:read
sourceRepo: avoqado-web-dashboard
sourceRef: aec30ae72949a0bb90936272ca376fbbc79dacf9
keywords:
  - nuevo cliente
  - dar de alta cliente
  - editar cliente
  - cambiar teléfono del cliente
  - mi cajera no puede meter a un cliente al grupo
  - no me deja cambiar el grupo del cliente
  - no tienes permiso para poner a un cliente en un grupo
---

## Antes de empezar

Necesitas permiso para ver clientes. Para dar de alta uno necesitas permiso para crear clientes, y para cambiar sus datos, permiso para editarlos.

Para poner, cambiar o quitar su *Grupo de Cliente* necesitas además *Editar grupos de clientes*, porque un grupo puede traer descuento. También *Ver grupos de clientes*: sin él, al editar la lista sólo trae *Sin Grupo*, y al dar de alta el campo puede no salir. De fábrica los tienen gerente, administrador y dueño.

## Pasos

1. En *Clientes* › *Todos los Clientes*, toca *Nuevo Cliente*.
2. Escribe el *Nombre*, el *Apellido* y al menos el *Email* o el *Teléfono*. Si quieres, también la *Fecha de nacimiento* y el *Grupo de Cliente*.
3. Toca *Crear Cliente*: sale «Cliente creado exitosamente».
4. Para cambiar uno, en la lista toca ⋯ › *Editar*, o abre el cliente y toca *Editar*. Haz el cambio y toca *Guardar Cambios*.

## Problemas frecuentes

- Debajo del campo sale lo que falta, por ejemplo «Pon al menos un correo o un teléfono para poder contactarlo» o «El teléfono debe tener al menos 10 caracteres».
- Al editar, el correo o el teléfono que el cliente ya tenía no se pueden dejar vacíos: escribe uno nuevo o déjalo como estaba.
- «No tienes permiso para poner a un cliente en un grupo. Pídeselo a un gerente.» (o «… para sacar a un cliente de su grupo …»): a tu puesto le falta *Editar grupos de clientes*. No se guardó nada, tampoco lo demás que cambiaste: deja el grupo como estaba (en un alta, *Sin Grupo*) y guarda otra vez. Si no tocas el grupo, lo demás se guarda normal.
- ¿Tu cajera no puede meter a un cliente al grupo? El dueño o un administrador abre *Configuración* › *Roles y permisos*, toca su puesto y en *Grupos de Clientes* marca *Ver grupos de clientes* y *Editar grupos de clientes*. Para cambiar a un cliente que ya existe, también *Editar información de clientes*.
- Si sale «El cliente se guardó, pero no se pudo registrar su consentimiento de marketing», el cliente sí quedó guardado; lo que no quedó es su permiso para recibir correos.
- Si sale «Error», el aviso trae la razón; si no la trae, dice «Ocurrió un error. Por favor intenta de nuevo.»
- Si al crear sale «Error», aunque diga que ya existe un cliente con ese correo o teléfono, no lo vuelvas a crear: pudo quedar creado en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
