"use client";

import { useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { applyOficioNumberToBody } from "./oficio-number";

interface UseOficioTemplateDraftOptions {
  targetId: number;
  fetchTemplate: (id: number) => Promise<unknown>;
  loadErrorMessage: string;
  onlyApplyWhenNonEmpty?: boolean;
  onCancel: () => void;
}

export function useOficioTemplateDraft({
  targetId,
  fetchTemplate,
  loadErrorMessage,
  onlyApplyWhenNonEmpty = false,
  onCancel,
}: UseOficioTemplateDraftOptions) {
  const toast = useToast();

  const [oficioNumber, setOficioNumber] = useState("");
  const [oficioHtml, setOficioHtml] = useState("");
  const [oficioCss, setOficioCss] = useState("");
  const [showEditor, setShowEditor] = useState(false);
  const [isLoadingTemplate, setIsLoadingTemplate] = useState(true);
  const [isSending, setIsSending] = useState(false);

  const onCancelRef = useRef(onCancel);
  const toastRef = useRef(toast);
  const oficioNumberRef = useRef(oficioNumber);
  const fetchTemplateRef = useRef(fetchTemplate);

  useEffect(() => {
    onCancelRef.current = onCancel;
    toastRef.current = toast;
    oficioNumberRef.current = oficioNumber;
    fetchTemplateRef.current = fetchTemplate;
  });

  useEffect(() => {
    let cancelled = false;
    fetchTemplateRef
      .current(targetId)
      .then((data) => {
        if (cancelled) return;
        const payload = data as { html?: string; css?: string };
        const rawHtml = payload.html ?? "";
        const nextHtml =
          onlyApplyWhenNonEmpty && !oficioNumberRef.current.trim()
            ? rawHtml
            : applyOficioNumberToBody(rawHtml, oficioNumberRef.current);
        setOficioHtml(nextHtml);
        setOficioCss(payload.css ?? "");
      })
      .catch(() => {
        if (cancelled) return;
        toastRef.current.error(loadErrorMessage);
        onCancelRef.current();
      })
      .finally(() => {
        if (!cancelled) setIsLoadingTemplate(false);
      });
    return () => {
      cancelled = true;
    };
  }, [targetId, loadErrorMessage, onlyApplyWhenNonEmpty]);

  return {
    toast,
    oficioNumber,
    setOficioNumber,
    oficioHtml,
    setOficioHtml,
    oficioCss,
    showEditor,
    setShowEditor,
    isLoadingTemplate,
    isSending,
    setIsSending,
  };
}
