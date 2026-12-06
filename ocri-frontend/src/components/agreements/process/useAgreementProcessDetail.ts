"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getAdendas, getDeliverables, getProcessStatus } from "@/lib/api";
import { Adenda, Deliverable, ProcessStatusResponse } from "@/types/agreements";
import { ProcessDetail } from "./shared";

const ETAPA3_STATUSES = [
  "PUBLICADO",
  "EN_SEGUIMIENTO",
  "SEGUIMIENTO_CONCLUIDO",
];

export function useAgreementProcessDetail(
  agreementId: number,
  defaultErrorMessage: string,
) {
  const hasValidId = Number.isInteger(agreementId) && agreementId > 0;

  const [status, setStatus] = useState<ProcessDetail | null>(null);
  const [deliverables, setDeliverables] = useState<Deliverable[]>([]);
  const [adendas, setAdendas] = useState<Adenda[]>([]);
  const [isLoadingDeliverables, setIsLoadingDeliverables] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const hasLoadedDeliverablesRef = useRef(false);
  const requestSeqRef = useRef(0);

  const loadData = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    try {
      setError(null);
      const data = (await getProcessStatus(
        agreementId,
      )) as ProcessStatusResponse;
      if (seq !== requestSeqRef.current) return;
      setStatus(data as unknown as ProcessDetail);

      if (ETAPA3_STATUSES.includes(data.agreement.process_status)) {
        if (!hasLoadedDeliverablesRef.current) {
          setIsLoadingDeliverables(true);
        }
        const [rawDeliverables, rawAdendas] = await Promise.all([
          getDeliverables(agreementId),
          getAdendas(agreementId),
        ]);
        if (seq !== requestSeqRef.current) return;
        setDeliverables(rawDeliverables as Deliverable[]);
        setAdendas(rawAdendas as Adenda[]);
        hasLoadedDeliverablesRef.current = true;
      } else {
        setDeliverables([]);
        setAdendas([]);
        hasLoadedDeliverablesRef.current = false;
      }
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current) return;
      const message =
        err instanceof Error ? err.message : defaultErrorMessage;
      setError(message);
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
        setIsLoadingDeliverables(false);
      }
    }
  }, [agreementId, defaultErrorMessage]);

  useEffect(() => {
    if (!hasValidId) return;
    hasLoadedDeliverablesRef.current = false;
    const t = setTimeout(() => {
      setDeliverables([]);
      setAdendas([]);
      setIsLoading(true);
      void loadData();
    }, 0);
    return () => clearTimeout(t);
  }, [loadData, hasValidId]);

  return {
    hasValidId,
    status,
    deliverables,
    adendas,
    isLoading,
    isLoadingDeliverables,
    error,
    loadData,
  };
}
