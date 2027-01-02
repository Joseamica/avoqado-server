---
title: Gestionar miembros del equipo
description: Agrega, revisa y administra usuarios asignados al local.
product: dashboard
category: equipo
featureCode: AVOQADO_TEAM
dashboardRoutes:
  - team
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-14
sourceRepo: avoqado-web-dashboard
popular: true
keywords:
  - miembros del equipo
  - cambiar el rol de alguien
  - sucursales de un usuario
  - el usuario no puede entrar
  - no le aparece la sucursal
  - ve información que no debería
  - no sabe usar su correo
  - no tiene correo
  - PIN incorrecto
  - no acepta letras
  - no me deja poner 8 números
  - quiero agregar a mi mesero sin correo
  - pedirle PIN al aceptar
  - se quedó sin PIN al volver a invitarlo
  - no me deja editar al dueño
  - no aparece Editar
  - no puedo cambiar a alguien con un rol mayor
  - no me deja activar a alguien
  - llegaste al límite de usuarios
  - no me deja reenviar la invitación
  - no me deja darle otra sucursal
  - le devolví la sucursal y quedó con otro rol
  - quedó de observador al devolverle la sucursal
  - no puede aceptar la invitación
---

## Antes de empezar

Gestionar miembros controla quién puede entrar al Dashboard y qué puede hacer dentro del local. Antes de agregar o modificar a alguien, define qué rol necesita: administración, operación, caja, servicio, host o solo lectura. Un rol con permisos de más puede exponer información sensible; un rol limitado puede bloquear tareas diarias.

Si tu negocio tiene varias sucursales, confirma si el usuario debe entrar a una sola ubicación o a varias.

## Pasos

1. Abre **RH > Personas**.
2. Busca al usuario por nombre o correo.
3. Abre el perfil para revisar rol, sucursales asignadas y estado.
4. Para agregar a alguien, usa el botón **Agregar al equipo** (ya no hay tarjetas separadas «Con correo» y «Solo TPV»). Escribe Nombre y Apellido y elige el rol. Se agrega a la sucursal en la que estás; si el rol es administrador o dueño y tú ves más de una sucursal, puedes marcar **Dar acceso a todas las sucursales**. Luego elige cómo va a entrar:
   - **Con PIN:** escribe un PIN. La persona entra hoy con ese PIN a la terminal (TPV) y al POS (tableta o computadora), con **Cambiar usuario**. No necesita correo y no entra al panel web.
   - **Con correo:** escribe sólo el correo. Le llega una invitación para entrar al panel. Para la terminal y el POS: con **Pedirle PIN al aceptar**, crea su PIN al aceptar; sin esa opción el PIN no es obligatorio y, si se queda sin PIN, se lo pones después con **Editar**. Ese PIN sirve sólo en la sucursal desde la que invitaste, aunque marques **Dar acceso a todas las sucursales**. Si ya estaba en tu equipo y elige un PIN nuevo al aceptar, ése es el que sirve en la sucursal desde la que invitaste. En lo demás, donde su acceso sigue activo conserva su PIN; donde estaba inactivo (dado de baja o suspendido por el límite del plan), vuelve sin PIN.
5. Si cambias permisos, explica al usuario que puede necesitar cerrar y volver a iniciar sesión.
6. Verifica después que el usuario vea las secciones necesarias.

### Reglas del formulario

- **Escribe sólo uno: PIN o correo.** Si llenas los dos, el formulario avisa: «Escribe sólo uno. Con PIN entra hoy a la terminal y al POS, sin correo. Con correo le llega una invitación para entrar al panel.» Elige **Quitar el correo** o **Quitar el PIN**.
- **El PIN sólo lleva números**, de 4 a 10, pero no de 8 (la terminal usa 8 números para el acceso de soporte). Usa 4 a 7, 9 o 10. Las letras no se pueden escribir.
- En **Equipo** de la sucursal, quien no tiene correo aparece como **Sin correo · entra con PIN** cuando en esa sucursal tiene PIN. En **Negocio > Personal** esas personas aparecen siempre como **Sin correo**.

### Entrar con PIN en el POS

Quien ya tiene la sesión abierta en la tableta o computadora toca **Cambiar usuario**, y el empleado escribe su PIN. También funciona después de que el dueño cambió de sucursal en el POS.

## Problemas frecuentes

Si un usuario no puede entrar al panel, revisa que el correo sea correcto y que el usuario esté activo. Si no sabe usar su correo o no tiene uno, agrégalo con PIN: entra a la terminal y al POS sin correo. Si ya tenía una invitación por correo, agregarlo con PIN es darlo de alta de nuevo, como una persona nueva: no convierte su cuenta. Si dice «PIN incorrecto», confirma que escribe el PIN de esa sucursal y que son sólo números; si el PIN que querías tiene 8 números, no se puede: elige uno de 4 a 7, 9 o 10. Si entra pero no ve una sección, revisa rol y permisos. Si no aparece una sucursal, falta asignación al local. Si alguien ve información que no debería, baja permisos de inmediato y revisa accesos en otras sucursales.

Si al activar a alguien (el interruptor **Activo** de su ficha, o **Activar** en el equipo de la organización) sale «Llegaste al límite de N usuarios…», tu plan ya está lleno: cada persona activa y cada invitación pendiente ocupa un lugar. Para activarla, desactiva a otra persona, cancela una invitación pendiente o mejora a Pro, que no tiene límite. El mismo aviso sale, y no se guarda nada, al **Reenviar** una invitación que ya venció (al reenviarla vuelve a ocupar un lugar), al darle a alguien otra sucursal en **Tiendas asignadas** si esa sucursal está llena, y a quien acepta una invitación a todas las sucursales si alguna de ellas está llena. Reenviar una invitación que todavía no vence y quitarle una sucursal a alguien siempre se puede. Se arregla igual: libera un lugar en esa sucursal o mejora a Pro.

Si le quitas una sucursal a alguien en **Tiendas asignadas** y después se la devuelves, vuelve con el rol que tenía ahí, pero nunca con uno mayor al más alto que tiene hoy en sus otras sucursales. El aviso al guardar lo dice: «Queda con el rol Gerente en Centro; Cajero en Norte». Su PIN sí se borra al quitársela: ponle uno nuevo para que entre a la terminal de esa sucursal. Si quedó con un rol que no es, cámbialo en **RH > Personas** de esa sucursal con **Editar**; en **Usuarios** del negocio, el rol que elijas se pone en todas sus sucursales.

Si eres gerente o administrador y en la ficha del dueño (o de alguien con un rol mayor al tuyo) no ves **Editar** ni **Desactivar**, es a propósito: nadie le cambia el PIN, lo desactiva, lo quita del equipo ni le cambia sus permisos a alguien con un rol mayor al suyo. Con tu mismo rol o uno menor sí puedes. Pídeselo al dueño. Lo mismo con un conjunto de permisos: si lo usa alguien con un rol mayor al tuyo, puedes cambiarle el nombre y el color, pero no sus permisos ni borrarlo.

## Recomendaciones de permisos

Asigna el menor permiso que permita hacer el trabajo. OWNER y ADMIN deben reservarse para personas que administran configuración, pagos, equipo o información sensible. MANAGER suele servir para supervisión operativa. CASHIER, WAITER, HOST y VIEWER deben usarse cuando el usuario solo necesita tareas específicas.

Cuando cambies un rol, pide al usuario cerrar y volver a iniciar sesión si no ve el cambio. Si el usuario trabaja en varias sucursales, valida cada asignación por separado porque puede tener rol distinto por local.

## Cuándo pedir ayuda

Escala si una invitación no llega, si el usuario acepta invitación pero no aparece activo o si los permisos visibles no coinciden con el rol asignado. Comparte correo, rol esperado, sucursal y captura del perfil del miembro.
