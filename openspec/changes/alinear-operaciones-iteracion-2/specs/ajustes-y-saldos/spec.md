# Ajustes y saldos

## Purpose

Registrar correcciones de inventario o dinero y preservar la integridad del historial y saldo de las cuentas financieras.

## ADDED Requirements

### Requirement: Ajustar stock o dinero con motivo

El sistema SHALL permitir entradas o salidas de stock en un PDV autorizado e ingresos o egresos en una cuenta habilitada del tenant mediante operaciones de ajuste con motivo libre. SHALL conservar el autor, la fecha y el movimiento asociado.

#### Scenario: Ajuste de inventario por una diferencia de traslado

- **WHEN** un usuario autorizado registra una baja de dos unidades con el motivo de la diferencia
- **THEN** el stock del PDV se reduce en dos y el historial muestra el motivo y el impacto asociado

#### Scenario: Ajuste financiero positivo

- **WHEN** se confirma un ingreso de 50 por ajuste en una cuenta habilitada
- **THEN** su saldo aumenta en 50 y el historial muestra un ingreso por ajuste

### Requirement: Rechazar débitos con saldo insuficiente

El sistema SHALL rechazar movimientos de dinero que dejen una cuenta con saldo negativo, incluyendo pagos de compra, egresos independientes, fletes y ajustes. Una solicitud con varias cuentas SHALL confirmarse de forma íntegra.

#### Scenario: Pago repartido con una cuenta sin fondos

- **WHEN** una cuenta con saldo de 100 debe debitar 120 como parte de un pago repartido
- **THEN** se rechaza el pago completo y se conservan los saldos y el historial previos

#### Scenario: Dos débitos compiten por el mismo saldo

- **WHEN** dos débitos simultáneos superarían en conjunto el saldo disponible
- **THEN** solo se confirman los que pueden cubrirse y el saldo no queda en negativo

### Requirement: Desactivar cuentas preservando su historial

Las cuentas financieras SHALL ser generales del tenant y poder desactivarse conservando sus movimientos. Solo cuentas habilitadas SHALL admitir nuevos impactos financieros.

#### Scenario: Operación histórica con una cuenta desactivada

- **WHEN** se consulta un pago anterior o se intenta registrar un pago nuevo en esa cuenta
- **THEN** el historial previo queda disponible y se rechaza el nuevo pago
