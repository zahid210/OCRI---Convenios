-- Índices compuestos para consultas frecuentes de seguimiento, notificaciones y estado de proceso.
CREATE INDEX `opinion_requests_agreement_id_stage_status_idx`
  ON `opinion_requests`(`agreement_id`, `stage`, `status`);

CREATE INDEX `deliverables_agreement_id_status_idx`
  ON `deliverables`(`agreement_id`, `status`);
