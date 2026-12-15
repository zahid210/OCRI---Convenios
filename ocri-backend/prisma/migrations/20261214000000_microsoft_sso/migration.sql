-- Inicio de sesión con Microsoft (correo institucional @uncp.edu.pe).
-- Cambios aditivos: no se pierde ningún dato existente.

-- Las cuentas que solo ingresan con Microsoft no tienen contraseña local.
ALTER TABLE `users` MODIFY `password` VARCHAR(255) NULL;

-- Object ID de Microsoft Entra ID, estado de la cuenta y último ingreso.
ALTER TABLE `users`
    ADD COLUMN `microsoft_oid` VARCHAR(64) NULL,
    ADD COLUMN `is_active` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `last_login_at` TIMESTAMP(0) NULL;

CREATE UNIQUE INDEX `users_microsoft_oid_unique` ON `users`(`microsoft_oid`);
