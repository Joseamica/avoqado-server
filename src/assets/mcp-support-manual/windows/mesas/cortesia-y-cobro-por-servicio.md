---
title: Dar de cortesía una cuenta o ponerle un cobro por servicio en el POS Windows
description: Regala toda la cuenta de una mesa o súmale un cobro por servicio (descorche, servicio por grupo), también con el PIN de un gerente.
product: windows
category: mesas
task: cortesia-y-cobro-por-servicio
requiredPermissions:
  - tables:read
  - orders:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
sourceRepo: avoqado-android
sourceRef: c9b9967f45cb40796b6a55daf2e25a2322d682c1
deviceTested: 2026-12-23
keywords:
  - cortesía en la cuenta
  - regalar la cuenta
  - cobro por servicio
  - cargo por servicio
  - descorche
  - propina automática por grupo
  - me pide código para dar cortesía
  - la cuenta cambió mientras se autorizaba
  - esta mesa tiene cambios sin sincronizar
  - cortesía en gris
  - el mesero no puede dar cortesía
  - quitar el cobro por servicio
  - no hay más cobros configurados
  - cobro por servicio sin internet
  - por sincronizar
  - no se sumó el servicio
  - todavía se está aplicando
---

## Antes de empezar

*Mesas* sale con esta computadora en el modo *Mesas*; si tu plan no la trae, dice «Esta función es parte del plan …». *Cortesía en la cuenta* pide el permiso de dar cortesías (de fábrica: gerente, administrador y dueño); *Cobros por servicio*, el de modificar la cuenta. Si el negocio tiene prendido el PIN de gerente, quien no tiene el permiso también puede: sale «Se necesita autorización» con la acción y su importe, y un gerente pone su PIN. Ese PIN sirve sólo para esa cuenta y ese importe.

## Pasos

1. En *Mesas*, toca la mesa y luego la pestaña *Acciones*. Si la ventana está angosta, toca antes *Ver cuenta* (en versiones anteriores, *Ver cheque*).
2. Para regalar la cuenta, toca *Cortesía en la cuenta*, elige el *Motivo* y toca *Dar de cortesía*.
3. Si sale «Se necesita autorización», un gerente escribe su PIN y toca *Autorizar*. Sale «Cuenta de cortesía — …» y los productos quedan en $0.00. Para cerrar la mesa, toca *Pagar*.
4. Para sumar un cobro por servicio, toca *Cobros por servicio* y, en «Disponibles», *Aplicar*. Si pide PIN, lo pone un gerente. Sale «Cobro por servicio aplicado» y se suma al total.
5. Para quitarlo, entra a *Cobros por servicio* y, en «Aplicados», toca *Quitar*. Con *Listo* se cierra la ventana.

## Problemas frecuentes

- *Cortesía en la cuenta* sale en gris: primero toca *Enviar*. Regala lo ya enviado; lo que agregues después se cobra.
- «La cuenta cambió mientras se autorizaba. Revísala y pide el PIN otra vez.»: alguien la cambió mientras el gerente ponía su PIN. No se regaló ni se sumó nada: revísala y repítelo.
- «Esta mesa tiene cambios sin sincronizar. Pide la autorización cuando terminen de subir.»: con internet tarda segundos; espera y vuelve a tocar.
- «Esta cuenta tiene un efectivo por revisar. Que un gerente lo revise primero.»: lo resuelve en *Operaciones por revisar*.
- «No se pudo confirmar. Revisa la cuenta» (si ya saliste, en el plano: «Mesa 5: …»): se cortó la conexión y pudo haber quedado. Si los productos no están en $0.00, o el cobro no sale en «Aplicados», toca otra vez: no se hace dos veces.
- «Ese cobro todavía se está aplicando. Espera un momento.»: el internet va lento y el primer toque sigue en camino. No lo repitas: aunque salgas de la mesa se aplica o se guarda para subir solo. En una versión anterior del POS, salir antes de tiempo lo perdía: revisa «Aplicados».
- «Ese cambio todavía se está guardando. Espera un momento.»: lo mismo con la cortesía. Si el internet falla cuando ya saliste de la mesa, en el plano sale «Mesa 5: Se aplicará al sincronizar»: quedó guardada y se pone sola.
- «Esta cuenta ya tiene un pago: para quitar o regalar productos, primero devuelve el pago.» (o «… para poner o quitar cargos por servicio, …»): cobra lo que falta o devuelve ese pago.
- «Ese PIN no autoriza «dar una cortesía»» (o «modificar la cuenta»): que lo ponga un gerente.
- «No tienes permiso para hacer esto. …»: el negocio tiene apagado el PIN de gerente. Que lo haga alguien con ese permiso desde su sesión.
- Un cobro que se puso solo por el número de personas también se quita con *Quitar*. Ya no vuelve solo a esa cuenta.
- «No hay más cobros configurados para esta sucursal.»: en el POS no se crean. Quien tenga permiso los da de alta en el panel: *Configuración* › *Cobros por servicio* › *Nuevo cobro*.
- «Mesa de … — solo lectura»: la mesa es de otro mesero: que lo haga él. El PIN del gerente deja cobrarla, no cambiarla.

## Sin internet

- Con tu permiso sí se puede: sale «Se aplicará al sincronizar», se guarda en la computadora y se pone solo al volver el internet; no lo repitas. La cortesía regala sólo lo que se veía al tocarla: lo que otra caja agregó mientras tanto se cobra.
- Una mesa que abriste sin internet en esta computadora: el cobro por servicio se suma de una vez al total, un porcentaje sube con cada ronda que envíes y la mesa se cobra en efectivo. En la ventana sale en «Aplicados» con «Por sincronizar». En una versión anterior del POS el total no lo sumaba y *Pagar* decía «Esta mesa tiene cambios sin sincronizar: cóbrala cuando se sincronicen.»: actualiza la app.
- Una mesa que ya existía antes de quedarte sin internet: con un cobro por servicio por subir no se puede cobrar hasta que vuelva.
- Lo pusiste por error y dice «Por sincronizar»: toca *Quitar*. Si dice «Se está sincronizando: quítalo cuando vuelva la conexión.», espera el internet y quítalo entonces. Si dice «No se pudo quitar el cobro» y «Esperando que suba el pago anterior», esa mesa ya tiene un efectivo por subir.
- «No se pudieron cargar los cobros por servicio. Vuelve a abrir esta ventana cuando haya conexión.»: esta computadora nunca ha bajado la lista. Con internet, abre una mesa y ya queda guardada.
- «Necesitas conexión para pedir autorización»: el PIN del gerente necesita internet. *Quitar* un cobro por servicio que ya subió, también.
