---
title: Usar la lista de espera en el POS Windows
description: Anota a un cliente en la lista de espera y, cuando haya lugar, conviértelo en cita o quítalo, en el POS Windows.
product: windows
category: reservas
task: lista-de-espera
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 34d9921851d12555a99acfda83eb5f9a06d0850f
keywords:
  - lista de espera
  - anotar cliente en espera
  - promover de la lista
  - quitar de la lista de espera
  - quité a alguien por error de la lista
  - se repite en la lista de espera
  - waitlist
  - no encuentro a un cliente
  - no me sale la alumna al buscar
  - buscar cliente no lo encuentra
---

## Antes de empezar

*Lista de espera* sale en *Más* cuando en esta computadora se activaron las reservas y el plan las incluye. La lista necesita conexión. Agregar y promover piden el permiso de crear reservaciones (promover, también el de editarlas), y quitar, el de cancelarlas. Elegir a un cliente guardado pide el permiso de ver clientes, y elegir el servicio al promover, el de ver el menú.

## Pasos

1. En *Más*, toca *Lista de espera*.
2. Toca el + de arriba.
3. Para elegir un cliente guardado, apaga *Invitado*, busca en *Buscar cliente* y selecciónalo. Para alguien sin registro, deja *Invitado* activado y escribe su *Nombre*.
4. Ajusta *Personas* y la *Fecha y hora*, y toca *Agregar*.
5. Cuando haya lugar, toca *Promover*: se abre la cita con su cliente, personas y horario; elige el servicio en *Seleccionar servicio*, un horario disponible en *Fecha y hora* y toca *Crear*.
6. Para sacarlo de la lista, toca *Quitar* y, cuando pregunte «¿Quitar a … de la lista de espera?», toca *Quitar* otra vez. Antes de la versión 2.25.87 no pregunta: sale al primer toque.

## Problemas frecuentes

- No te sale alguien que sí es tu cliente: con internet, *Buscar cliente* encuentra a cualquiera del negocio por nombre, teléfono o correo. En una versión anterior a la 2.25.87 sólo busca entre los 50 clientes dados de alta más recientemente: actualiza la app; mientras, agrégalo desde el panel. No lo des de alta otra vez: quedaría repetido.
- «50 de 120: escribe más para afinar»: hay más personas con ese texto. Escribe también su apellido o su teléfono.
- «Sin conexión: buscando sólo entre los clientes guardados en este aparato» o «No se pudo buscar en el servidor: mostrando sólo los clientes guardados en este aparato»: que no salga no quiere decir que no exista. Búscalo otra vez cuando vuelva el internet.
- Si *Agregar* no se prende, abajo dice qué falta: «Busca y elige un cliente para agregarlo», «Escribe el nombre del cliente para agregarlo» o, desde la versión 2.25.85, «Completa el teléfono o bórralo para agregarlo».
- *Promover* y *Quitar* sólo salen para quien sigue esperando.
- Si quitaste a alguien por error, vuelve a agregarlo con el +. Entra como nuevo: pierde el lugar que tenía.
- «No se pudo quitar» trae el motivo. Antes de repetirlo, con internet cierra la lista y vuelve a abrirla: si ya no aparece, sí salió.
- Con internet lento, desde la versión 2.25.86 mientras manda se apaga el botón *Agregar* y no se puede cambiar ni cerrar nada hasta tener respuesta (con el internet muy mal, hasta unos 20 segundos). En una versión anterior, cada toque de más anotaba otra vez a la misma persona: deja un renglón y toca *Quitar* en los repetidos.
- Desde la versión 2.25.86, si algo falla lo dice y lo que escribiste se queda en la ventana:
  - «No se pudo agregar» trae el motivo. No quedó anotado: arréglalo y toca *Agregar* otra vez.
  - «No se pudo confirmar» quiere decir que no hubo respuesta y puede que sí haya quedado. Cuando vuelva la conexión, abre otra vez *Lista de espera* y revisa si ya está: agrégalo de nuevo sólo si no aparece.
- En una versión anterior no sale ningún aviso: si la ventana no se cierra, ciérrala tú y busca a la persona en la lista igual, antes de agregarla otra vez.
- Si la lista no se pudo cargar, desde la versión 2.25.86 dice «Sin conexión» o «No se pudo cargar la lista de espera»: toca *Reintentar*. En una versión anterior decía «No hay solicitudes de lista de espera» aunque sí hubiera; con internet, cierra la lista y vuelve a abrirla.
