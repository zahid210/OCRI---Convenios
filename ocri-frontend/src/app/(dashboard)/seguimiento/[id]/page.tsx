"use client";

import { use } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, Loader2 } from "lucide-react";
import { useUser } from "@/components/user-provider";
import { canManage } from "@/lib/auth";
import Stage3Seguimiento from "@/components/agreements/process/Stage3Seguimiento";
import AgreementHeader from "@/components/agreements/process/AgreementHeader";
import { useAgreementProcessDetail } from "@/components/agreements/process/useAgreementProcessDetail";

export default function SeguimientoDetailPage({
    params,
}: {
    params: Promise<{ id: string }>;
}) {
    const { id } = use(params);
    const router = useRouter();
    const user = useUser();
    const manage = canManage(user);
    const agreementId = Number(id);

    const {
        hasValidId,
        status,
        deliverables,
        adendas,
        isLoading,
        isLoadingDeliverables,
        error,
        loadData,
    } = useAgreementProcessDetail(
        agreementId,
        "Error al cargar el seguimiento",
    );

    if (!hasValidId) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
                <AlertTriangle className="h-12 w-12 text-red-500" />
                <p className="text-red-600">
                    Identificador de seguimiento inválido.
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
                    {error || "No se pudo cargar el seguimiento"}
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
                    onClick={() => router.push("/seguimiento")}
                    className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-primary transition-colors cursor-pointer"
                >
                    <ArrowLeft className="h-4 w-4" />
                    Volver a Bandeja de Seguimiento
                </button>
            </div>
            <AgreementHeader
                agreement={agreement}
                fallbackCode={`#${agreementId}`}
            />

            <Stage3Seguimiento
                agreementId={agreementId}
                processStatus={agreement.process_status}
                deliverables={deliverables}
                adendas={adendas}
                isLoadingDeliverables={isLoadingDeliverables}
                canManage={manage}
                currentEndDate={agreement.end_date}
                currentResponsables={agreement.responsables}
                onRefresh={loadData}
            />
        </div>
    );
}
