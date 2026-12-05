-- M-6: Amplía documents.file_path para soportar rutas con resolution_number/tramite_code largo.
ALTER TABLE `documents`
  MODIFY COLUMN `file_path` VARCHAR(512) NOT NULL;

-- C-3: Restaura unicidad real en opinion_requests para Etapa 1 (adenda_id IS NULL)
-- usando una columna generada almacenada que normaliza NULL a 0.
ALTER TABLE `opinion_requests`
  ADD COLUMN `adenda_key` BIGINT UNSIGNED GENERATED ALWAYS AS (COALESCE(`adenda_id`, 0)) STORED;

CREATE UNIQUE INDEX `opinion_requests_unique_scope`
  ON `opinion_requests`(`agreement_id`, `dependencia_id`, `stage`, `adenda_key`);
