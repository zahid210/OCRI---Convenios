-- Fase 3 · Parte B (M4): restricciones de integridad UNIQUE y CHECK en MariaDB 10.11.
-- Todas las tablas fueron auditadas previamente sobre `ocri` con 0 violaciones.
-- Nota: `adendas.resolution_number` NO lleva UNIQUE por regla de negocio de OCRI.
-- En `documents`, las opiniones de adenda vinculan `opinion_request_id` y `adenda_id`
-- simultáneamente; por ello la exclusividad mutua se aplica respecto a `deliverable_id`.

-- 1. UNIQUE en institutions.name (reemplaza al índice no único redundante institutions_name_index)
CREATE UNIQUE INDEX `institutions_name_key` ON `institutions`(`name`);
DROP INDEX `institutions_name_index` ON `institutions`;

-- 2. Restricciones CHECK de dominio (enforced en MariaDB 10.11)
ALTER TABLE `agreements`
  ADD CONSTRAINT `agreements_dates_check`
  CHECK (`start_date` IS NULL OR `end_date` IS NULL OR `end_date` >= `start_date`);

ALTER TABLE `adendas`
  ADD CONSTRAINT `adendas_correlative_check`
  CHECK (`correlative` > 0);

ALTER TABLE `deliverables`
  ADD CONSTRAINT `deliverables_version_check`
  CHECK (`version` >= 1);

ALTER TABLE `documents`
  ADD CONSTRAINT `documents_owner_exclusivity_check`
  CHECK (`deliverable_id` IS NULL OR (`opinion_request_id` IS NULL AND `adenda_id` IS NULL));
