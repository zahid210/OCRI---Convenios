"use client";

import { useState, useEffect } from "react";
import { fetchApi } from "@/lib/api";
import { canCreate } from "@/lib/auth";
import { useUser } from "@/components/user-provider";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getAgreementCode } from "@/lib/utils";
import { PROCESS_STATUS_LABELS } from "@/components/agreements/process/shared";
import { isProposal as isProposalStatus } from "@/components/agreements/process/AgreementHeader";
import type { ProcessStatus } from "@/types/agreements";
import { ClickableTableRow } from "@/components/ui/clickable-table-row";
import {
  FileCheck,
  Clock,
  AlertCircle,
  ArrowUpRight,
  Plus,
  ListOrdered,
  FileSearch,
  Loader2,
  FileText,
  FileSpreadsheet,
  ExternalLink,
} from "lucide-react";

interface Agreement {
  id: number;
  resolution_number?: string | null;
  tramite_code?: string | null;
  title?: string;
  institutions?: {
    name?: string;
    country?: string;
  };
  process_status?: ProcessStatus;
  validity_status?: string;
  end_date?: string;
  temporal_status?: "VIGENTE" | "POR_VENCER" | "VENCIDO" | "SIN_FECHA";
  days_remaining?: number | null;
}

interface AgreementsResponse {
  data?: Agreement[];
  [key: string]: unknown;
}

interface ReportsSummaryResponse {
  total?: number;
  vigentes?: number;
  proximos_a_vencer?: number;
  vencidos?: number;
  en_tramite?: number;
  [key: string]: unknown;
}

export default function DashboardPage() {
  const router = useRouter();
  const user = useUser();
  const [stats, setStats] = useState({
    vigentes: 0,
    por_vencer: 0,
    vencidos: 0,
  });
  const [recentAgreements, setRecentAgreements] = useState<Agreement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let mounted = true;

    async function loadDashboardData() {
      try {
        setError(null);
        const [summaryRes, recentRes] = await Promise.all([
          fetchApi<ReportsSummaryResponse>("/reports/summary", {
            signal: controller.signal,
          }),
          fetchApi<AgreementsResponse>("/agreements?per_page=5", {
            signal: controller.signal,
          }),
        ]);

        if (!mounted) return;
        setStats({
          vigentes: summaryRes?.vigentes ?? 0,
          por_vencer: summaryRes?.proximos_a_vencer ?? 0,
          vencidos: summaryRes?.vencidos ?? 0,
        });

        const recentData = recentRes?.data;
        setRecentAgreements(Array.isArray(recentData) ? recentData : []);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (!mounted) return;
        console.error("Error al cargar datos del dashboard:", err);
        setError(
          err instanceof Error
            ? err.message
            : "Ocurrió un error al cargar el resumen de convenios.",
        );
      } finally {
        if (mounted) setLoading(false);
      }
    }
    void loadDashboardData();
    return () => {
      mounted = false;
      controller.abort();
    };
  }, []);

  return (
    <div className="space-y-6 pb-12 font-sans text-gray-700">
      {error && (
        <div className="border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}
      {/* Contenedor de Métricas Estilo Institucional */}
      <div className="bg-white border border-gray-200 shadow-sm">
        <div className="px-6 py-4 border-b border-gray-200">
          <h2 className="text-lg font-normal text-gray-700">
            Resumen de Convenios
          </h2>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-gray-200">
          {/* Vigentes */}
          <div className="p-6 flex items-center justify-between">
            <div>
              <div className="text-4xl font-semibold text-gray-800">
                {loading ? (
                  <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
                ) : (
                  stats.vigentes
                )}
              </div>
              <p className="mt-1 text-sm text-gray-500">Vigentes</p>
            </div>
            <FileCheck className="h-10 w-10 text-green-600 stroke-[1.5]" />
          </div>

          {/* Prontos a Vencer */}
          <div className="p-6 flex items-center justify-between">
            <div>
              <div className="text-4xl font-semibold text-gray-800">
                {loading ? (
                  <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
                ) : (
                  stats.por_vencer
                )}
              </div>
              <p className="mt-1 text-sm text-gray-500">Prontos a Vencer</p>
            </div>
            <Clock className="h-10 w-10 text-yellow-500 stroke-[1.5]" />
          </div>

          {/* Vencidos */}
          <div className="p-6 flex items-center justify-between">
            <div>
              <div className="text-4xl font-semibold text-gray-800">
                {loading ? (
                  <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
                ) : (
                  stats.vencidos
                )}
              </div>
              <p className="mt-1 text-sm text-gray-500">Vencidos</p>
            </div>
            <AlertCircle className="h-10 w-10 text-red-600 stroke-[1.5]" />
          </div>
        </div>
      </div>

      {/* Grid Principal */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
        {/* Tabla de Convenios Recientes */}
        <div className="lg:col-span-3 flex flex-col border border-gray-200 bg-white shadow-sm overflow-hidden">
          <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 bg-white">
            <h2 className="text-lg font-normal text-gray-700">
              Convenios Recientes
            </h2>
            <Link
              href="/convenios"
              className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-800 transition-colors"
            >
              <span>Ver todos</span>
              <ArrowUpRight className="h-4 w-4" />
            </Link>
          </div>

          <div className="overflow-x-auto flex-1 p-4">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-surface border-y border-gray-200">
                  <th className="py-3 px-4 text-sm font-medium text-gray-600">
                    Convenio / Código
                  </th>
                  <th className="py-3 px-4 text-sm font-medium text-gray-600">
                    Tipo
                  </th>
                  <th className="py-3 px-4 text-sm font-medium text-gray-600 hidden sm:table-cell">
                    Institución
                  </th>
                  <th className="py-3 px-4 text-sm font-medium text-gray-600 hidden md:table-cell">
                    País
                  </th>
                  <th className="py-3 px-4 text-sm font-medium text-gray-600">
                    Estado
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-gray-500">
                      <div className="flex justify-center items-center gap-2">
                        <Loader2 className="h-5 w-5 animate-spin text-gold" />
                        <span className="text-sm">Cargando registros...</span>
                      </div>
                    </td>
                  </tr>
                ) : recentAgreements.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="py-8 text-center text-sm text-gray-500"
                    >
                      No se encontraron registros recientes.
                    </td>
                  </tr>
                ) : (
                  recentAgreements.map((agreement) => {
                    const isProposal = isProposalStatus(
                      agreement.process_status,
                    );
                    const isRejected =
                      agreement.process_status === "NO_SUSCRITO";
                    const isSuspended =
                      agreement.validity_status === "SUSPENDIDO";
                    const isRescinded =
                      agreement.validity_status === "RESCINDIDO";
                    const isExpired =
                      agreement.temporal_status === "VENCIDO" ||
                      (agreement.temporal_status === undefined &&
                        agreement.end_date &&
                        agreement.end_date.slice(0, 10) <
                          new Intl.DateTimeFormat("en-CA", {
                            timeZone: "America/Lima",
                            year: "numeric",
                            month: "2-digit",
                            day: "2-digit",
                          }).format(new Date()));
                    const stateLabel = isRejected
                      ? PROCESS_STATUS_LABELS.NO_SUSCRITO
                      : isProposal
                        ? PROCESS_STATUS_LABELS[
                            agreement.process_status ?? "RECEPCIONADA"
                          ]
                        : isRescinded
                          ? "Rescindido"
                          : isSuspended
                            ? "Suspendido"
                            : agreement.temporal_status === "POR_VENCER"
                              ? "Por vencer"
                              : isExpired
                                ? "Vencido"
                                : "Vigente";
                    const stateBadge = isRejected || isRescinded
                      ? "bg-red-50 text-red-700 border-red-200"
                      : isProposal ||
                          isSuspended ||
                          agreement.temporal_status === "POR_VENCER"
                        ? "bg-amber-50 text-amber-800 border-amber-200"
                        : isExpired
                          ? "bg-red-50 text-red-700 border-red-200"
                          : "bg-green-50 text-green-700 border-green-200";
                    return (
                      <ClickableTableRow
                        key={agreement.id}
                        className="hover:bg-gray-50 transition-colors cursor-pointer"
                        onClick={() =>
                          router.push(
                            isProposal
                              ? `/propuestas/${agreement.id}`
                              : `/convenios/${agreement.id}`,
                          )
                        }
                        ariaLabel={`Abrir ${isProposal || isRejected ? "propuesta" : "convenio"} ${agreement.title || agreement.resolution_number || agreement.id}`}
                      >
                        <td className="py-3 px-4 text-sm text-gray-800">
                          <span
                            className="block line-clamp-2 min-w-0"
                            title={agreement.title}
                          >
                            {agreement.title ||
                              `${isProposal || isRejected ? "Propuesta" : "Convenio"} #${agreement.id}`}
                          </span>
                          {getAgreementCode(agreement) && (
                            <span className="block text-[11px] font-mono text-primary-hover font-semibold">
                              {getAgreementCode(agreement)}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`inline-block px-2 py-1 text-xs border font-medium ${
                              isProposal || isRejected
                                ? "bg-blue-50 text-blue-700 border-blue-200"
                                : "bg-primary text-white border-primary"
                            }`}
                          >
                            {isProposal || isRejected ? "Propuesta" : "Convenio"}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-sm text-gray-600 hidden sm:table-cell">
                          {agreement.institutions?.name || "No especificada"}
                        </td>
                        <td className="py-3 px-4 text-sm text-gray-600 hidden md:table-cell">
                          {agreement.institutions?.country || "N/D"}
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`inline-block px-2 py-1 text-xs border ${stateBadge}`}
                          >
                            {stateLabel}
                          </span>
                        </td>
                      </ClickableTableRow>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Panel Lateral */}
        <div className="space-y-6 lg:col-span-1">
          {/* Acciones Rápidas */}
          <div className="border border-gray-200 bg-white p-5 shadow-sm space-y-4">
            <h3 className="text-base font-medium text-gray-700 border-b border-gray-100 pb-2">
              Acciones Rápidas
            </h3>
            <div className="flex flex-col gap-3">
              {canCreate(user) && (
                <Link
                  href="/propuestas/create"
                  className="flex items-center justify-center gap-2 w-full bg-gold hover:bg-gold-dark text-white px-4 py-2.5 text-sm transition-colors"
                >
                  <Plus className="h-4 w-4" />
                  <span>Nueva Propuesta</span>
                </Link>
              )}

              <Link
                href="/convenios"
                className="flex items-center gap-2.5 w-full bg-white hover:bg-gray-50 text-gray-600 px-4 py-2.5 text-sm transition-colors border border-gray-300"
              >
                <ListOrdered className="h-4 w-4" />
                <span>Directorio de Convenios</span>
              </Link>

              <Link
                href="/reports"
                className="flex items-center gap-2.5 w-full bg-white hover:bg-gray-50 text-gray-600 px-4 py-2.5 text-sm transition-colors border border-gray-300"
              >
                <FileSearch className="h-4 w-4" />
                <span>Generar Reporte</span>
              </Link>
            </div>
          </div>

          {/* Sistemas Institucionales */}
          <div className="border border-gray-200 bg-white p-5 shadow-sm space-y-3">
            <h3 className="text-base font-medium text-gray-700 border-b border-gray-100 pb-2 mb-4">
              Sistemas Institucionales
            </h3>

            <div className="flex flex-col gap-2">
              {/* Enlace Trámite Documentario */}
              <a
                href="https://erptramitedoc.uncp.edu.pe/"
                target="_blank"
                rel="noreferrer"
                className="group flex items-center justify-between p-2 -mx-2 hover:bg-gray-50 border border-transparent hover:border-gray-200 transition-colors"
              >
                <div className="flex items-center gap-3">
                  <div className="bg-gray-100 p-1.5 border border-gray-200">
                    <FileText className="h-4 w-4 text-gray-500" />
                  </div>
                  <span className="text-sm text-gray-600 group-hover:text-gray-800">
                    Trámite Documentario
                  </span>
                </div>
                <ExternalLink className="h-3 w-3 text-gray-400 group-hover:text-gold transition-colors" />
              </a>

              {/* Enlace Excel en OneDrive */}
              <a
                href="https://outlook.cloud.microsoft/"
                target="_blank"
                rel="noreferrer"
                className="group flex items-center justify-between p-2 -mx-2 hover:bg-gray-50 border border-transparent hover:border-gray-200 transition-colors"
              >
                <div className="flex items-center gap-3">
                  <div className="bg-gray-100 p-1.5 border border-gray-200">
                    <FileSpreadsheet className="h-4 w-4 text-gray-500" />
                  </div>
                  <span className="text-sm text-gray-600 group-hover:text-gray-800">
                    Excel en OneDrive
                  </span>
                </div>
                <ExternalLink className="h-3 w-3 text-gray-400 group-hover:text-gold transition-colors" />
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
