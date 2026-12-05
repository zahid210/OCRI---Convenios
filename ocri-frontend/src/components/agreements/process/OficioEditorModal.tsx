"use client";

import { useEffect } from "react";
import { FileText, X } from "lucide-react";
import OficioEditor from "./OficioEditor";

interface OficioEditorModalProps {
  title?: string;
  initialHtml: string;
  css?: string;
  onChange: (html: string) => void;
  onClose: () => void;
}

export default function OficioEditorModal({
  title = "Previsualizar y editar oficio",
  initialHtml,
  css,
  onChange,
  onClose,
}: OficioEditorModalProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-2 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="bg-white border border-gray-200 shadow-xl w-full max-w-5xl h-[95dvh] sm:h-[92dvh] flex flex-col overflow-hidden">
        <div className="bg-surface border-b border-gray-200 px-4 sm:px-6 py-3 sm:py-4 flex items-center gap-2">
          <FileText className="h-4 w-4 text-gold shrink-0" />
          <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-700">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            title="Cerrar"
            aria-label="Cerrar"
            className="ml-auto p-1 text-gray-500 hover:text-gray-800 transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 bg-gray-100 overflow-hidden">
          <OficioEditor
            initialHtml={initialHtml}
            css={css}
            onChange={onChange}
          />
        </div>
        <div className="flex justify-end gap-3 px-4 sm:px-6 py-3 sm:py-4 border-t border-gray-200 bg-surface">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm border border-gray-300 text-gray-600 hover:bg-gray-50 transition-colors"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
}
