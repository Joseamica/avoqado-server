---
title: Quitar la huella de una persona
description: Revisa en la ficha de cada persona si tiene huella para entrar a la caja y quítala cuando haga falta.
product: dashboard
category: equipo
featureCode: AVOQADO_TEAM
dashboardRoutes:
  - team/:memberId
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-12
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-miembros
keywords:
  - quitar la huella
  - borrar la huella
  - huella digital
  - lector de huellas
  - registrada el
  - sirve en todas las cajas activadas de la sucursal
  - ya no trabaja aquí y tiene huella
  - no me reconoce la huella
  - la huella ya había cambiado
  - no se pudo quitar la huella
  - no aparece quitar la huella
  - no me deja quitar la huella del dueño
---

## Antes de empezar

Si tu negocio usa el lector de huellas en el POS de Avoqado para Windows, cada persona puede entrar a la caja con su dedo en lugar de su PIN. La huella se registra en la computadora de la caja, en **Ajustes > Lector de huellas**. En el panel ves quién la tiene y puedes quitarla.

Quitar la huella sirve cuando alguien deja de trabajar contigo, cuando la caja ya no la reconoce y hay que registrarla otra vez, o cuando la persona lo pide: usar la huella es voluntario y su PIN siempre sigue sirviendo.

Para quitarla necesitas el permiso **Editar miembros del equipo**, y la persona no puede tener un rol mayor al tuyo: un gerente no le quita la huella al dueño ni a un administrador. Está en todos los planes, sin costo extra.

## Qué significa la línea «Huella» de la ficha

En la ficha de la persona, debajo de su correo, su PIN y su sucursal, sale **Huella** con «Registrada el {fecha} por {quien}. Sirve en todas las cajas activadas de la sucursal.»

- La fecha es el día en que se registró y el nombre es quien la registró en la caja. Si no se sabe quién, sale sólo la fecha.
- «Todas las cajas activadas de la sucursal» son las computadoras de esta sucursal donde se activó el lector. En cada una, la primera vez que la persona pone el dedo, la caja le pide su PIN una vez; después ya entra con el dedo.
- Si la persona no tiene huella en esta sucursal, la línea no sale.

## Pasos

1. Abre **RH > Personas** y entra a la ficha de la persona.
2. En la línea **Huella**, haz clic en **Quitar**.
3. En la ventana «¿Quitar la huella de {nombre}? En todas las cajas tendrá que entrar con su PIN hasta que se la vuelvan a registrar.», haz clic en **Quitar**. Si te arrepientes, usa **Cancelar**.
4. Sale el aviso **Huella quitada** y la línea desaparece de la ficha.

Desde ahí la persona entra con su PIN en todas las cajas. Si quiere volver a usar su dedo, otra persona con permiso le registra la huella de nuevo en la caja.

## Problemas frecuentes

**Dice «La huella ya había cambiado. Revisa la ficha.»** Alguien la quitó o la volvió a registrar mientras tenías la ficha abierta. No se quitó nada: revisa la línea **Huella** y, si todavía sale, vuelve a quitarla.

**Dice «No se pudo quitar la huella».** La huella sigue como estaba. Vuelve a intentarlo en un momento.

**En la ficha del dueño o de un administrador no aparece «Quitar».** Es a propósito: nadie le quita la huella a alguien con un rol mayor al suyo, ni desde el panel, ni desde la caja, ni desde el asistente. Pídeselo al dueño.

**No veo el botón Quitar.** Te falta el permiso **Editar miembros del equipo**. Pídeselo a tu administrador, o quítala en la caja (**Ajustes > Lector de huellas**) con la autorización de un encargado.

**No veo la línea Huella.** Esa persona no tiene huella registrada en esta sucursal.

**Ya la quité y una caja todavía la reconoce.** Las cajas con internet se enteran solas en alrededor de un minuto. Una caja sin internet se entera cuando vuelve la conexión.

## Cuándo pedir ayuda

Escala si al quitar la huella sale el error varias veces seguidas, o si después de varios minutos con internet una caja sigue dejando entrar a la persona con su dedo. Comparte el nombre de la persona, la sucursal y una captura de su ficha.
