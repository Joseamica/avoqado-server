---
title: Abrir y cerrar la caja en la terminal
description: Abre la caja con el efectivo inicial y ciérrala con el conteo de efectivo en la terminal, cuando el negocio usa la caja.
product: tpv
category: caja
task: abrir-y-cerrar-caja
requiredPermissions:
  - tpv-shifts:create
  - tpv-shifts:close
money: true
versionMin: 2.16.0
sourceRepo: avoqado-tpv
sourceRef: 37e242a51c6aa5dece16406c16aa46b05f2bf2ab
deviceTested: 2026-11-18
keywords:
  - abrir caja
  - cerrar caja
  - turno de caja
  - corte de caja
  - arqueo
  - fondo de caja
  - no puedo abrir la caja
  - caja cerrada en otro aparato
  - pin de gerente para abrir caja
  - pin de gerente para cerrar caja
  - no puedo cerrar la caja
  - turnos de caja
  - contar efectivo
  - cierre pendiente
  - reembolso rechazado
  - la caja no termina de cerrar
  - ya lo vi liberar el cierre
  - estado desconocido
  - abrir caja sin internet
  - caja pendiente de revision
  - el servidor no acepto la apertura
  - apertura http
---

## Antes de empezar

El botón *Caja* (en versiones anteriores, *Turnos de caja*) sale en el inicio sólo si el negocio usa la caja.

La caja la abren y la cierran los puestos de mesero, cajero, gerente, administrador y dueño (el negocio puede cambiarlo en los permisos de cada puesto). Cocina, hostess y consulta no la abren. Quien no puede cerrarla la cierra con el PIN de un gerente (app 2.26.0 o más nueva).

## Pasos

1. En el inicio, toca *Caja*.
2. Para abrir, toca *Abrir caja* (o *Abrir nueva caja*), escribe el *Efectivo Inicial* o toca un monto sugerido, y toca *Abrir caja*.
3. Para cerrar, toca *Cerrar caja*.
4. Si sale *Contar efectivo* (en versiones anteriores, *Arqueo de caja*), cuenta el efectivo, escribe el *Efectivo total contado* (incluye el fondo inicial) y toca *Cerrar y conciliar*.
5. Si no vas a contar, toca *Cerrar sin conteo* y luego *Sí, cerrar sin conteo*. Si no sale el conteo, confirma con *Cerrar caja*.
6. Al cerrar, la pantalla dice «Cierre pendiente» hasta que Avoqado confirma el cierre, y después «Caja cerrada». Si sale *Listo*, tócalo.

## Problemas frecuentes

- «Caja pendiente de revisión» con «El servidor no aceptó la apertura de esta caja» (en la 2.25.1 y anteriores sale «Apertura» con un código): NO repitas los cobros ni borres los datos de la app: el efectivo cobrado sigue guardado en la terminal. Vuelve a mandarla: toca *Revisar registros pendientes* y luego *Actualizar / enviar*. Si ahora sí la acepta, sus cobros y su cierre suben solos. En la 2.25.1 y anteriores ese botón no la manda: actualiza la terminal y hazlo después. Si vuelve a salir, toca *Ver detalles* y avisa a soporte con el «Código para soporte». Para seguir vendiendo, un cajero o gerente entra con su usuario, toca *Cerrar caja* y luego *Abrir nueva caja*: la terminal manda antes la que estaba pendiente; con el PIN de un gerente no se puede («El servidor no aceptó una caja de esta terminal y por eso el PIN no alcanza»).
- «Después de esta caja ya se abrió otra en esta terminal, así que no se puede volver a mandar desde aquí»: lo cobrado sigue guardado en la terminal. No borres los datos de la app ni repitas los cobros, y avisa a soporte.
- «Caja pendiente de revisión» con «El servidor no aceptó el cierre de esta caja» (antes salía «Cierre» con un código): el cierre sigue guardado en la terminal, pero no se va a enviar solo. Toca *Ver detalles* y avisa a soporte con el «Código para soporte».
- «Caja pendiente de revisión» con otro motivo: léelo y toca *Revisar registros pendientes*.
- «Cierre pendiente» que no termina y arriba «1 reembolso rechazado» (app 2.24.2 o más nueva): toca *Ver detalles* y *Revisar registros pendientes*, y lee el motivo. El reembolso SÍ se hizo: NO lo repitas. Toca *Ya lo vi — liberar el cierre* en cada reembolso y luego *Actualizar / enviar*. Si el motivo dice «Avoqado ya abrió un caso», Avoqado ya lo está revisando con el negocio; si dice «Un gerente debe conciliarlo a mano», que el gerente guarde el *Folio* que sale ahí.
- Si a un reembolso con «No se pudo registrar» no le sale *Ya lo vi — liberar el cierre*, tu puesto no puede cerrar la caja: que entre alguien que sí pueda. En versiones anteriores a la 2.24.2 el botón no existe: actualiza la terminal.
- «Cierre guardado en este aparato» con «Pendiente de confirmación. No es un corte definitivo.»: el cierre todavía no se confirma; toca *Listo*.
- «Tu puesto no puede abrir la caja: un cajero, gerente o el dueño pondrá su PIN» (app 2.22.4 o más nueva): toca *Abrir caja* (o *Abrir nueva caja*), escribe el *Efectivo Inicial* y toca *Abrir caja*; luego alguien que sí pueda abrirla escribe su PIN en «PIN de un gerente» y toca *Autorizar*. El PIN necesita internet.
- «Para cerrarla, un gerente pone su PIN» (app 2.26.0 o más nueva): toca *Cerrar caja*; alguien que sí pueda cerrarla escribe su PIN en «PIN de un gerente» y toca *Autorizar*, y luego cuenta el efectivo como siempre. El PIN necesita internet; después el cierre se envía solo aunque se vaya la red.
- «Tu puesto no puede cerrar la caja. Pide a un gerente o al dueño que entre y la cierre»: el negocio tiene apagado el PIN de gerente. Que esa persona entre con su usuario y la cierre.
- «La caja cambió. Vuelve a abrir Caja.» o «Entró otra persona después del PIN»: no se guardó nada. Sal de *Caja*, vuelve a entrar y toca otra vez *Cerrar caja*.
- «Tu puesto no puede abrir la caja. Pide a un cajero, gerente o al dueño que entre y la abra»: el negocio tiene apagado el PIN de gerente. Que esa persona entre con su usuario, abra la caja y salga.
- En versiones anteriores a la 2.22.4, sin permiso el botón sale en gris con «No tienes permiso para abrir la caja»: que entre alguien que sí pueda abrirla.
- «CLOSED · envío PENDING» y otra hora en *Ver detalles* › *Historial de este aparato* (2.25.1 y anteriores): «CLOSED» es una caja cerrada y «PENDING» es que su cierre falta por confirmarse. No hay nada que corregir: al actualizar la terminal sale en español y con la hora del negocio.
- «Caja cerrada o cerrándose en otro aparato»: la caja se cerró en otra terminal, en la tablet o en el panel. Si el negocio ya abrió otra, la terminal la usa sola en cuanto se conecta (desde la 2.22.4, también si quien entró es de Cocina). Si no hay otra abierta, toca *Abrir nueva caja*.

## Sin internet

La caja también se abre sin internet: toca *Caja* y *Abrir caja*. En el inicio, la franja «Sin caja abierta en este aparato» o «Caja cerrada» dice «toca para abrir la caja» (en la versión 2.25.1 y anteriores decía «Estado desconocido»). Si dice «la abre un cajero o gerente», tu puesto no puede abrirla. Si dice «Sin conexión al servidor», ahí todavía no se puede: conéctala una vez a internet para que baje los ajustes de la sucursal.

Si arriba dice «Sin conexión · guardado en este aparato», la apertura o el cierre quedaron guardados en la terminal y se envían después.
