-- Fase 2 (A2 y M1): creación de 7 índices compuestos y eliminación de 7 índices redundantes/legacy.
-- Orden seguro para InnoDB: primero se crean los nuevos índices y luego se eliminan los redundantes,
-- garantizando que toda clave foránea conserve siempre al menos un índice de respaldo.

-- 1. Nuevos índices compuestos (A2)
CREATE INDEX `agreements_process_status_registered_at_id_idx`
  ON `agreements`(`process_status`, `registered_at`, `id`);

CREATE INDEX `agreements_institution_id_process_status_idx`
  ON `agreements`(`institution_id`, `process_status`);

CREATE INDEX `agreements_validity_status_process_status_end_date_idx`
  ON `agreements`(`validity_status`, `process_status`, `end_date`);

CREATE INDEX `documents_agreement_id_created_at_idx`
  ON `documents`(`agreement_id`, `created_at`);

CREATE INDEX `documents_opinion_request_id_document_type_id_idx`
  ON `documents`(`opinion_request_id`, `document_type_id`);

CREATE INDEX `deliverables_agreement_id_type_requested_at_idx`
  ON `deliverables`(`agreement_id`, `type`, `requested_at`);

CREATE INDEX `deliverable_observations_deliverable_id_created_at_idx`
  ON `deliverable_observations`(`deliverable_id`, `created_at`);

-- 2. Eliminación de los 4 índices redundantes declarados en schema.prisma (M1)
DROP INDEX `agreements_process_status_idx` ON `agreements`;
DROP INDEX `agreements_validity_status_idx` ON `agreements`;
-- Respaldado por `documents_deliverable_id_direction_idx (deliverable_id, direction)`:
DROP INDEX `documents_deliverable_id_idx` ON `documents`;
-- Respaldado por `opinion_requests_unique_scope (agreement_id, dependencia_id, stage, adenda_key)`
-- y `opinion_requests_agreement_id_stage_status_idx (agreement_id, stage, status)`:
DROP INDEX `opinion_requests_agreement_id_dependencia_id_stage_idx` ON `opinion_requests`;

-- 3. Eliminación de los 3 índices legacy presentes solo en BD (M1, SQL manual)
-- Respaldado por `documents_agreement_id_stage_idx`, `documents_agreement_id_document_type_id_idx`
-- y `documents_agreement_id_created_at_idx`:
DROP INDEX `documents_agreement_id_foreign` ON `documents`;
-- Respaldado por `opinion_requests_unique_scope` y `opinion_requests_agreement_id_stage_status_idx`:
DROP INDEX `opinion_requests_agreement_id_idx` ON `opinion_requests`;
-- Respaldado por `deliverables_agreement_id_status_idx`, `deliverables_agreement_id_type_idx`
-- y `deliverables_agreement_id_type_requested_at_idx`:
DROP INDEX `deliverables_agreement_id_idx` ON `deliverables`;
