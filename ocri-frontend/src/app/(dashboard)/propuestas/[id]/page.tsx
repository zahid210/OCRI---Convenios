"use client";
// noinspection DuplicatedCode

import { useCallback, useEffect, useRef, useState, use } from "react";
import { useRouter } from "next/navigation";
import { getProcessStatus } from "@/lib/api";
import { AlertTriangle, ArrowLeft, Loader2 } from "lucide-react";
import { ProcessStatusResponse } from "@/types/agreements";
import { useUser } from "@/components/user-provider";
import { canManage } from "@/lib/auth";
import Stage1Propuesta from "@/components/agreements/process/Stage1Propuesta";
import Stage2Registro from "@/components/agreements/process/Stage2Registro";
import AgreementHeader from "@/components/agreements/process/AgreementHeader";
import { ProcessDetail } from "@/components/agreements/process/shared";

export default function PropuestaDetailPage({
    params,
}: {
    params: Promise<{ id: string }>;
}) {
    const resolvedParams = use(params);
    const agreementId = Number(resolvedParams.id);
    const router = useRouter();
    const user = useUser();
    const manage = canManage(user);

    const hasValidId = Number.isInteger(agreementId) && agreementId > 0;

    const [status, setStatus] = useState<ProcessDetail | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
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
        } catch (err: unknown) {
            if (seq !== requestSeqRef.current) return;
            const message =
                err instanceof Error
                    ? err.message
                    : "Error al cargar la propuesta";
            setError(message);
        } finally {
            if (seq === requestSeqRef.current) {
                setIsLoading(false);
            }
        }
    }, [agreementId]);

    useEffect(() => {
        if (!hasValidId) return;
        const t = setTimeout(() => {
            setError(null);
            setIsLoading(true);
            void loadData();
        }, 0);
        return () => clearTimeout(t);
    }, [loadData, hasValidId]);

    if (!hasValidId) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
                <AlertTriangle className="h-12 w-12 text-red-500" />
                <p className="text-red-600">
                    Identificador de propuesta inválido.
                </p>
                <button
                    onClick={() => router.back()}
                    className="text-primary underline"
                >
                    Volver
                </button>
            </div>
        );
    }

    if (isLoading) {
        return (
            <div className="flex items-center justify-center min-h-[400px]">
                <Loader2 className="h-8 w-8 animate-spin text-gold" />
            </div>
        );
    }

    if (error || !status) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
                <AlertTriangle className="h-12 w-12 text-red-500" />
                <p className="text-red-600">
                    {error || "No se pudo cargar la propuesta"}
                </p>
                <button
                    onClick={() => router.back()}
                    className="text-primary underline"
                >
                    Volver
                </button>
            </div>
        );
    }

    const { agreement } = status;

    return (
        <div className="space-y-4 pb-12 font-sans text-gray-700">
            <div className="flex items-center gap-2">
                <button
                    onClick={() => router.push("/propuestas")}
                    className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-primary transition-colors cursor-pointer"
                >
                    <ArrowLeft className="h-4 w-4" />
                    Volver a Bandeja de Propuestas
                </button>
            </div>
            <AgreementHeader
                    agreement={agreement}
                    fallbackCode={`#${agreementId}`}
                />

            <Stage1Propuesta
                agreementId={agreementId}
                status={status}
                canManage={manage}
                onRefresh={loadData}
            />

            {/* Decisión de Rectorado sobre la propuesta */}
            {(agreement.process_status === "ENVIADO_A_RECTORADO" ||
                agreement.process_status === "NO_SUSCRITO" ||
                agreement.process_status === "SUSCRITO") && (
                <Stage2Registro
                    agreementId={agreementId}
                    processStatus={agreement.process_status}
                    decision={agreement.rectorate_decision}
                    decidedAt={agreement.rectorate_decision_at}
                    publishedAt={agreement.published_at}
                    registeredAt={agreement.registered_at}
                    canManage={manage}
                    onRefresh={loadData}
                />
            )}
        </div>
    );
}
