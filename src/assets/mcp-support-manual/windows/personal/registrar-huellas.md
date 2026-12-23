---
title: Activar el lector de huellas y registrar huellas en el POS Windows
description: Activa el lector de huellas en la caja y registra o quita la huella de cada persona, para que entre con el dedo en lugar del PIN.
product: windows
category: personal
task: registrar-huellas
requiredPermissions:
  - teams:update
versionMin: 2.25.75
sourceRepo: avoqado-android
sourceRef: 217e15168f44865ee10b37b68ef282215d5f859d
keywords:
  - lector de huellas
  - huella digital
  - registrar huella
  - dar de alta la huella
  - activar el lector
  - activar en esta caja
  - quitar la huella
  - borrar la huella
  - no me deja registrar la huella
  - registrar huella en gris
  - no veo el lector
  - falta el controlador del lector
  - elige el lector
  - pide a otro gerente que registre tu huella
  - se venció el registro
---

## Antes de empezar

El lector de huellas se conecta por USB a la computadora y sólo se usa en el POS Windows. Está en todos los planes, sin costo extra.

Activar la caja, registrar y quitar huellas necesitan internet y el permiso de editar el equipo. Quien no lo tiene puede hacerlo igual: la caja pide «Se necesita autorización» y un gerente autoriza con su PIN.

Cada persona registra su huella una sola vez y le sirve en todas las cajas activadas de la sucursal. Nadie registra su propia huella: la registra otra persona, y quien la da acepta el aviso con su PIN. Para usarla después, ve «Entrar, autorizar y checar con la huella en el POS Windows».

## Pasos

1. En *Más*, abre *Ajustes* y, en *Hardware y aparatos*, *Lector de huellas* (también sale si buscas «huella»). Arriba debe decir «Conectado».
2. Si dice «Esta caja todavía no usa huellas», da clic en *Activar en esta caja*. Se hace una vez en cada computadora.
3. Da clic en *Registrar huella* y elige a la persona; puedes usar *Buscar persona*. Si ya tiene, junto a su puesto dice «· Ya tiene huella». Si eres tú: «Tú · otro gerente autoriza».
4. La persona lee el aviso, escribe su PIN donde dice «{nombre}, escribe tu PIN para aceptar» y da clic en *Aceptar*.
5. Con «Pon tu dedo índice (1 de 4)», la persona pone el mismo dedo 4 veces, plano y centrado, hasta que se llene la huella en pantalla.
6. Cuando salga «Huella guardada, {nombre}. Ya sirve en todas las cajas activadas de la sucursal.», da clic en *Entendido*.

## Quitar una huella

En la misma página, en «Con huella en esta sucursal», da clic en *Quitar* junto a la persona y confirma con *Quitar* en «¿Quitar la huella de {nombre}?». Sale «Huella quitada»: desde ahí, en todas las cajas entra con su PIN. También se puede quitar en el panel, en la ficha de la persona.

## Problemas frecuentes

- *Registrar huella* en gris: el lector no dice «Conectado». Si dice «No veo el lector», revisa el cable USB. Si hay varios lectores sale «Elige el lector»: marca el tuyo (sale como «USB …»).
- Si sale «Este lector cambia de nombre si lo desconectas: al volver a conectarlo, elígelo otra vez.», después de desconectarlo vuelve a marcarlo en «Elige el lector».
- Si dice «Falta el controlador del lector», Windows no deja abrir el lector: le falta su controlador u otro programa lo está usando. Cierra ese programa; si sigue, pide ayuda para instalar el controlador.
- Si sale «Esta caja no tiene activado el lector de huellas.», activa esta caja (paso 2).
- Si sólo sale «Huella guardada, {nombre}.», sí quedó: las demás cajas la reciben en unos minutos.
- Si sale «Pide a otro gerente que registre tu huella.», nadie puede registrar su propia huella: que la registre otra persona con permiso.
- Si sale «Ese no es el PIN de {nombre}.», la persona escribe su propio PIN, no el de quien registra. Si sale «Esta persona no tiene PIN. Asígnale uno en el panel antes de registrar su huella.», ponle un PIN en el panel y vuelve a empezar.
- Si sale «No pude registrar tu huella: pon el dedo plano, centrado y siempre igual», vuelve a poner el mismo dedo, sin moverlo.
- Si sale «Este dedo ya está registrado como {nombre}.» o «Este dedo se parece a otra huella registrada. Usa otro dedo.», registra otro dedo.
- Si sale «Se venció el registro. Empieza otra vez.», pasaron unos 3 minutos: da clic en *Entendido* y vuelve a *Registrar huella*.
- Si sale «Este negocio no usa el PIN de gerente: un gerente tiene que entrar con su usuario («Cambiar usuario») y hacerlo aquí. Nadie registra su propia huella.» (en versiones anteriores, «…no usa la autorización de un encargado…»), el negocio tiene apagado el PIN de gerente: que un gerente entre con su usuario (*Cambiar usuario*) y la registre ahí; o prende *Activar el PIN de gerente* en el panel, en *Información de la sucursal* › *Información Básica*.
- Si sale «La autorización venció. Pide otra vez que autorice un gerente.», vuelve a empezar y que un gerente autorice otra vez.
- Si al quitar sale «No puedes quitar la huella de alguien con un rol mayor al tuyo.», quien autorizó tiene un rol menor que esa persona (por ejemplo, un gerente con la huella del dueño). Que la quite alguien de su mismo rol o mayor: si es la del dueño, el dueño, aquí o en el panel. La huella sigue puesta.
- Si sale «Esta caja necesita actualizarse para registrar huellas.», actualiza el POS.
- Si sale «No pude guardar las huellas en esta computadora. Mientras, entren con su PIN.», todos entran con su PIN; si el aviso no se quita, pide ayuda.

## Sin internet

- Activar, registrar y quitar no funcionan sin internet y nada se guarda para después: sale «Sin conexión: para registrar o quitar huellas se necesita internet. Mientras, entren con su PIN.».
- Si el internet se cae al final del registro sale «No se pudo guardar: revisa el internet.»: cuando vuelva, da clic en *Reintentar*; no hay que poner el dedo otra vez.
- Quien ya tiene huella la sigue usando sin internet, con la lista guardada en la caja.
