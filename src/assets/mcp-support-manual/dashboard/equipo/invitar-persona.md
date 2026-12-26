---
title: Agregar a una persona al equipo en el panel
description: Agrega a alguien desde RH › Personas con un PIN (entra hoy a la terminal y al POS) o con su correo (le llega una invitación al panel).
product: dashboard
category: equipo
task: invitar-persona
requiredPermissions:
  - teams:read
  - teams:invite
sourceRepo: avoqado-web-dashboard
sourceRef: d9a9e334a7322684eebf0f8fa9d66703584e0829
keywords:
  - invitar empleado
  - agregar mesero
  - dar de alta empleado
  - invitar miembro
  - agregar al equipo
  - agregar sin correo
  - no tiene correo
  - no me deja poner 8 números
  - pedirle PIN al aceptar
  - se quedó sin PIN al volver a invitarlo
  - no me sale propietario
  - dar acceso a todas las sucursales
  - otra sucursal llegó al límite de usuarios
  - invitar otro dueño
  - límite de mi plan
  - no me deja agregar más personas
  - cuántos usuarios permite mi plan
---

## Antes de empezar

El menú ahora se llama *RH* (antes *Equipo*). Necesitas permiso para ver el equipo y para agregar personas.

## Pasos

1. En *RH* › *Personas*, toca *Agregar al equipo*.
2. Escribe el *Nombre* y el *Apellido* y elige el *Rol*.
3. Con PIN: escribe el *PIN*, sólo números, de 4 a 10 pero no de 8 (la terminal usa 8 para el acceso de soporte). Entra hoy a la terminal y al POS, sin correo, y no entra al panel.
4. Con correo: deja el PIN vacío y escribe el *Correo (opcional)*. Le llega una invitación para entrar al panel.
5. Escribe sólo uno. Si llenas los dos, el formulario dice «Escribe sólo uno» y te deja *Quitar el correo* o *Quitar el PIN*.
6. Toca *Agregar al equipo* (con PIN) o *Mandar invitación* (con correo).

## Problemas frecuentes

- Si al tocar *Agregar al equipo* sale «Llegaste al límite de tu plan …», ya usas todos los lugares de tu plan, contando las invitaciones pendientes: la ventana dice cuántos son (en Gratis, 2) y, si lo hay, qué plan trae más. Si tu usuario no puede cambiar el plan, te dice que se lo pidas a quien lo administra. Si le estabas dando acceso a todas las sucursales, el aviso rojo dice cuál es la que está llena.
- Si agregas con PIN y *Dar acceso a todas las sucursales* y el aviso dice que otra sucursal «llegó al límite» de usuarios, la llena es ésa, no la que tienes abierta: libera ahí un lugar o mejora su plan. Antes de repetir, revisa en *Personas* si ya quedó: pudo entrar en las que sí tenían lugar.
- Si la persona no tiene correo o no sabe usarlo, agrégala con PIN.
- Con correo, el PIN de la terminal y el POS lo crea la persona al aceptar si activaste *Pedirle PIN al aceptar*; si no, no es obligatorio y, si se queda sin PIN, se lo pones después con *Editar*. Sirve sólo en la sucursal desde la que invitaste.
- Si reinvitas a alguien que ya estaba en el equipo y elige un PIN nuevo al aceptar, ése es el que sirve en la sucursal desde la que invitaste. En lo demás, donde su acceso sigue activo conserva su PIN; donde estaba inactivo (dado de baja o suspendido por el límite del plan), vuelve sin PIN.
- Con correo, «Invitación enviada» quiere decir que la invitación quedó creada: el panel no confirma que el correo haya llegado.
- Si ya hay una invitación pendiente para ese correo, el panel ofrece volver a enviarla.
- Si no ves el rol *Propietario* ni *Dar acceso a todas las sucursales*, el formulario dice «Para invitar a otro Propietario o dar acceso a todas las sucursales, pídeselo al dueño del negocio.»: sólo el dueño del negocio puede darlos, desde su propio panel.
- Si sale «Error», el aviso trae la razón; si no la trae, dice «Error al enviar la invitación».
