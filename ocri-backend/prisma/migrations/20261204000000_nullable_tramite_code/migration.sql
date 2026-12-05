-- Permite que las propuestas nazcan sin código (tramite_code NULL).
-- El código del convenio se asigna recién al registrarlo formalmente en Etapa 2
-- junto con resolution_number, y se iguala la longitud a VARCHAR(255).
ALTER TABLE `agreements`
  MODIFY COLUMN `tramite_code` VARCHAR(255) NULL;
