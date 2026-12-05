-- Oleada 3 (M-9): índices compuestos de rendimiento y eliminación de índice redundante en opinion_requests.
CREATE INDEX `agreements_validity_status_end_date_idx` ON `agreements`(`validity_status`, `end_date`);
CREATE INDEX `agreements_process_status_end_date_idx` ON `agreements`(`process_status`, `end_date`);
CREATE INDEX `agreements_registered_at_idx` ON `agreements`(`registered_at`);

CREATE INDEX `documents_deliverable_id_direction_idx` ON `documents`(`deliverable_id`, `direction`);
CREATE INDEX `documents_agreement_id_document_type_id_idx` ON `documents`(`agreement_id`, `document_type_id`);

DROP INDEX `opinion_requests_adenda_id_idx` ON `opinion_requests`;
