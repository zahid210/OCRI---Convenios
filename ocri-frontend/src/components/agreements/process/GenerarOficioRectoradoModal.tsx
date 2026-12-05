"use client";

import { useEffect, useRef, useState } from "react";
import { FileText, Loader2 } from "lucide-react";
import { getOficioRectoradoTemplate } from "@/lib/api";
import { useToast } from "@/components/ui/toast";
import OficioEditorModal from "./OficioEditorModal";
import { ModalShell } from "./shared";
import { applyOficioNumberToBody } from "./oficio-number";

interface GenerarOficioRectoradoPayload {
  bodyHtml: string;
  oficio_number: string;
}

interface GenerarOficioRectoradoModalProps {
  agreementId: number;
  onGenerate: (payload: GenerarOficioRectoradoPayload) => Promise<void>;
  onCancel: () => void;
}

export default function GenerarOficioRectoradoModal({
  agreementId,
  onGenerate,
  onCancel,
}: GenerarOficioRectoradoModalProps) {
  const toast = useToast();

  const [oficioHtml, setOficioHtml] = useState("");
  const [oficioCss, setOficioCss] = useState("");
  const [oficioNumber, setOficioNumber] = useState("");
  const [showEditor, setShowEditor] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSending, setIsSending] = useState(false);

  const onCancelRef = useRef(onCancel);
  const toastRef = useRef(toast);
  const oficioNumberRef = useRef(oficioNumber);

  useEffect(() => {
    onCancelRef.current = onCancel;
    toastRef.current = toast;
    oficioNumberRef.current = oficioNumber;
  });

  useEffect(() => {
    let cancelled = false;
    getOficioRectoradoTemplate(agreementId)
      .then((data) => {
        if (cancelled) return;
        const payload = data as { html?: string; css?: string };
        const rawHtml = payload.html ?? "";
        setOficioHtml(
          oficioNumberRef.current.trim()
            ? applyOficioNumberToBody(rawHtml, oficioNumberRef.current)
            : rawHtml,
        );
        setOficioCss(payload.css ?? "");
      })
      .catch(() => {
        if (cancelled) return;
        toastRef.current.error(
          "No se pudo cargar la plantilla del oficio a Rectorado.",
        );
        onCancelRef.current();
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agreementId]);

  const handleSubmit = async () => {
    if (!oficioHtml || !oficioHtml.trim()) {
      toast.error("El contenido del oficio no puede estar vacío.");
      return;
    }
    if (!oficioNumber.trim()) {
      toast.error("Debe indicar el N° de Oficio.");
      return;
    }
    setIsSending(true);
    try {
      await onGenerate({ bodyHtml: oficioHtml, oficio_number: oficioNumber });
    } catch {
      /* el error ya se notifica en el padre; el modal permanece abierto */
    } finally {
      setIsSending(false);
    }
  };

  return (
    <>
      <ModalShell
        title="Generar Oficio a Rectorado"
        icon={FileText}
        footer={
          <>
            <button
              onClick={onCancel}
              className="px-4 py-2 text-sm border border-gray-300 text-gray-600 hover:bg-gray-50 transition-colors"
            >
              Cancelar
            </button>
            <button
              onClick={handleSubmit}
              disabled={isSending || isLoading}
              className="px-4 py-2 text-sm bg-gold hover:bg-gold-dark text-white transition-colors disabled:opacity-50 inline-flex items-center gap-2"
            >
              {isSending && <Loader2 className="h-4 w-4 animate-spin" />}
              <FileText className="h-4 w-4" />
              Generar y Adjuntar
            </button>
          </>
        }
      >
        <div className="p-6 space-y-4">
          <div>
            <label className="block text-xs font-semibold uppercase text-gray-500 mb-2">
              Documento a generar
            </label>
            <button
              type="button"
              onClick={() => setShowEditor(true)}
              disabled={isLoading}
              className="w-full inline-flex items-center justify-center gap-2 border border-dashed border-gray-300 bg-gray-50 px-4 py-3 text-sm text-gray-700 hover:border-gold hover:text-gold transition-colors disabled:opacity-50"
            >
              {isLoading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FileText className="h-4 w-4" />
              )}
              Previsualizar y editar
            </button>
          </div>
          <div className="border-t border-gray-200 pt-4">
            <div className="mt-4">
              <label className="block text-xs font-semibold uppercase text-gray-500 mb-1">
                N° de Oficio <span className="text-red-500">*</span>
              </label>
              <input
                value={oficioNumber}
                maxLength={80}
                onChange={(e) => {
                  setOficioNumber(e.target.value);
                  // La vista previa debe mostrar el mismo número que el PDF.
                  if (e.target.value.trim()) {
                    setOficioHtml((prev) =>
                      applyOficioNumberToBody(prev, e.target.value),
                    );
                  }
                }}
                className="w-full border border-gray-300 px-3 py-2 text-sm text-gray-800 placeholder-gray-400 focus:outline-none focus:border-gold"
                placeholder="Ej: 045-2026-OCRI"
              />
            </div>
          </div>
        </div>
      </ModalShell>

      {showEditor && (
        <OficioEditorModal
          title="Previsualizar y editar oficio a Rectorado"
          initialHtml={oficioHtml}
          css={oficioCss}
          onChange={setOficioHtml}
          onClose={() => setShowEditor(false)}
        />
      )}
    </>
  );
}
