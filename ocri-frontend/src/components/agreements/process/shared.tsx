'use client';

import { ReactNode, useEffect, useRef, useState } from 'react';
import {
    AlertTriangle,
    Ban,
    Check,
    ChevronDown,
    ChevronUp,
    ClipboardList,
    Clock,
    FileText,
    MessageSquare,
    Send,
    ShieldCheck,
    type LucideIcon,
} from 'lucide-react';
import {
    AdendaStatus,
    AdendaType,
    Agreement,
    DeliverableStatus,
    DeliverableType,
    OpinionRequest,
    ProcessStatus,
    ProcessStatusResponse,
} from '@/types/agreements';

/** Respuesta de estado con el convenio extendido (campos usados por Etapas 2 y 3) */
export type ProcessDetail = Omit<ProcessStatusResponse, 'agreement'> & {
    agreement: ProcessStatusResponse['agreement'] & Partial<Agreement>;
};

export const PROCESS_STATUS_LABELS: Record<ProcessStatus, string> = {
    RECEPCIONADA: 'Recepcionada',
    OPINIONES_EN_CURSO: 'Opiniones en Curso',
    OPINIONES_COMPLETAS: 'Opiniones Completas',
    EXPEDIENTE_TECNICO_LISTO: 'Expediente Técnico Listo',
    ENVIADO_A_RECTORADO: 'Enviado a Rectorado',
    NO_SUSCRITO: 'No Suscrito',
    SUSCRITO: 'Suscrito',
    PUBLICADO: 'Publicado',
    REGISTRADO: 'Registrado',
    EN_SEGUIMIENTO: 'En Seguimiento',
    SEGUIMIENTO_CONCLUIDO: 'Seguimiento Concluido',
};

/** Flujo lineal (NO_SUSCRITO es rama terminal sobre la posición de SUSCRITO) */
export const PROCESS_FLOW: ProcessStatus[] = [
    'RECEPCIONADA',
    'OPINIONES_EN_CURSO',
    'OPINIONES_COMPLETAS',
    'EXPEDIENTE_TECNICO_LISTO',
    'ENVIADO_A_RECTORADO',
    'SUSCRITO',
    'REGISTRADO',
    'PUBLICADO',
    'EN_SEGUIMIENTO',
    'SEGUIMIENTO_CONCLUIDO',
];

// Se importa (y no solo se reexporta) porque `deliverableBadge` usa
// `DELIVERABLE_STATUS_COLORS` para componer el estado efectivo; la
// reexportación posterior conserva los imports previos de otros componentes.
import {
    DELIVERABLE_STATUS_COLORS,
    OPINION_STATUS_COLORS,
    VALIDITY_COLORS,
} from '../../ui/status-colors';

export const OPINION_STATUS_LABELS: Record<string, string> = {
    GENERADA: 'Generada',
    ENVIADA: 'Enviada',
    RESPONDIDA: 'Respondida',
    VALIDADA: 'Validada',
    OBSERVADA: 'Observada',
    CANCELADA: 'Cancelada',
};

export { OPINION_STATUS_COLORS, DELIVERABLE_STATUS_COLORS, VALIDITY_COLORS };

export const DOCUMENT_TYPE_LABELS: Record<string, string> = {
    OFICIO_SOLICITUD: 'Oficio de Solicitud de Convenio',
    PROPUESTA_CONVENIO: 'Propuesta de Convenio Inicial',
    DICTAMEN: 'Dictamen',
    DOCUMENTO_DE_ORIGEN: 'Documento de Origen',
    OFICIO_SOLICITUD_OPINION: 'Oficio de Solicitud de Opinión',
    OFICIO_RESPUESTA_OPINION: 'Oficio de Respuesta de Opinión',
    EXPEDIENTE_TECNICO: 'Expediente Técnico',
    INFORME_TECNICO_OCRI: 'Informe Técnico / Opinión OCRI',
    OFICIO_ENVIO_RECTORADO: 'Oficio de Envío a Rectorado',
    OFICIO_RESPUESTA_RECTORADO: 'Oficio de Respuesta a Rectorado',
    PROPUESTA_CONVENIO_FIRMA: 'Propuesta de Convenio para Firmar (.docx)',
    CONVENIO_FIRMADO: 'Convenio Firmado Escaneado',
    PUBLICACION: 'Publicación del Convenio',
};

export const DOC_TYPE_ACCEPT: Record<string, string> = {
    PROPUESTA_CONVENIO: '.pdf',
    PROPUESTA_CONVENIO_FIRMA: '.docx',
};

export const DELIVERABLE_STATUS_LABELS: Record<DeliverableStatus, string> = {
    SOLICITADO: 'Solicitado',
    ACEPTADO: 'Solicitud validada',
    RECIBIDO: 'Recibido',
    OBSERVADO: 'Observado',
    REGISTRADO: 'Registrado',
};

export const DELIVERABLE_TYPE_LABELS: Record<DeliverableType, string> = {
    PLAN_DE_TRABAJO: 'Plan de Trabajo',
    INFORME_SEMESTRAL: 'Informe Semestral',
    INFORME_FINAL: 'Informe Final',
};

export const ADENDA_TYPE_LABELS: Record<AdendaType, string> = {
    ADENDA_PRORROGA: 'Prórroga de Vigencia',
    ADENDA_MODIFICACION: 'Modificación y Ampliación',
};

export const ADENDA_STATUS_META: Record<
    AdendaStatus,
    { label: string; color: string }
> = {
    EN_OPINIONES: {
        label: 'En opiniones',
        color: 'bg-blue-50 text-blue-700 border-blue-200',
    },
    REGISTRADA: {
        label: 'Registrada',
        color: 'bg-green-50 text-green-700 border-green-200',
    },
    CANCELADA: {
        label: 'No suscrita',
        color: 'bg-red-50 text-red-700 border-red-200',
    },
};

/**
 * Estado efectivo de un entregable para el badge de la interfaz.
 *
 * En la base el estado pasa a `SOLICITADO` al crear el entregable (botón
 * "Iniciar Seguimiento" / "Solicitar Informe"), pero el pedido al responsable
 * no se produce hasta que se genera y envía el oficio de solicitud: hasta
 * entonces no se le pidió nada. Sin esta distinción el badge anunciaba
 * "Solicitado" en un convenio donde el documento ni siquiera existía.
 *
 * No se agrega un estado nuevo al enum porque el resto del flujo (la aceptación
 * exige oficio generado, los informes se habilitan con el plan REGISTRADO) ya
 * funciona sobre `SOLICITADO`; lo que faltaba era decirlo en pantalla.
 */
export function deliverableBadge(
    status: DeliverableStatus,
    tieneSolicitud: boolean,
): { label: string; color: string } {
    if (status === 'SOLICITADO' && !tieneSolicitud) {
        return {
            label: 'Pendiente de solicitud',
            color: 'bg-amber-50 text-amber-700 border-amber-200',
        };
    }
    return {
        label: DELIVERABLE_STATUS_LABELS[status],
        color: DELIVERABLE_STATUS_COLORS[status],
    };
}

export const VALIDITY_LABELS: Record<string, string> = {
    PENDIENTE: 'Pendiente',
    VIGENTE: 'Vigente',
    SUSPENDIDO: 'Suspendido',
    RESCINDIDO: 'Rescindido',
    VENCIDO: 'Vencido',
};

/**
 * Ícono y color por estado de solicitud de opinión, alineados con el mapa de
 * colores del "Resumen de Solicitudes de Opinión" (Etapa 1). ENVIADA declara
 * `animate-pulse`, pero `OpinionStatusIcon` la acota en el tiempo para que no
 * pulse indefinidamente.
 */
export const OPINION_STATUS_RESUME: Record<
    string,
    { icon: LucideIcon; className: string }
> = {
    GENERADA: { icon: Clock, className: 'text-gray-600' },
    ENVIADA: { icon: Send, className: 'text-blue-600 animate-pulse' },
    RESPONDIDA: { icon: MessageSquare, className: 'text-amber-600' },
    VALIDADA: { icon: ShieldCheck, className: 'text-green-600' },
    OBSERVADA: { icon: AlertTriangle, className: 'text-red-600' },
    CANCELADA: { icon: Ban, className: 'text-gray-500' },
};

/**
 * Ventana en la que una solicitud ENVIADA sigue considerándose "en curso".
 * Pasado ese plazo la animación se detiene: la dependencia ya tuvo tiempo de
 * responder y si no lo hizo, un pulso permanente miente sobre el estado.
 */
const ENVIADA_PULSE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Marca de estado de una solicitud: ícono + color, sin texto visible.
 *
 * `sentAt` acota la animación de ENVIADA. Sin él (o con una fecha antigua) el
 * ícono queda estático, de modo que un envío que nunca avançó deja de parecer
 * un proceso en curso.
 */
export function OpinionStatusIcon({
    status,
    sentAt,
    responded = false,
}: {
    status: string;
    sentAt?: string | null;
    responded?: boolean;
}) {
    // `Date.now()` no es puro y react-hooks/purity lo rechaza en el cuerpo del
    // render, y react-hooks/set-state-in-effect prohíbe resolverlo en un
    // efecto. Se toma una sola referencia de tiempo al montar y se compara
    // contra ella: la ventana es de días, así que no hace falta reevaluar.
    const [mountedAt] = useState(() => Date.now());

    const sent = sentAt == null ? NaN : new Date(sentAt).getTime();
    const isRecent =
        sentAt == null || (!Number.isNaN(sent) && mountedAt - sent < ENVIADA_PULSE_WINDOW_MS);

    const { icon: Icon, className } =
        responded && status !== 'CANCELADA'
            ? { icon: ClipboardList, className: 'text-green-600' }
            : (OPINION_STATUS_RESUME[status] ?? {
                  icon: Clock,
                  className: 'text-gray-600',
              });

    const pulsating = className.includes('animate-pulse') && isRecent;

    const label =
        responded && status !== 'CANCELADA'
            ? 'Respondida'
            : OPINION_STATUS_LABELS[status] || status;
    const title =
        status === 'ENVIADA' && !pulsating
            ? `${label} · sin respuesta de la dependencia`
            : label;

    return (
        <span
            className={`flex h-7 w-7 shrink-0 items-center justify-center ${className.replace(
                'animate-pulse',
                '',
            )}${pulsating ? ' animate-pulse' : ''}`}
            title={title}
            aria-label={title}
        >
            <Icon className="h-4 w-4" />
        </span>
    );
}

export function TemporalBadge({
    dueAt,
    warningDays,
}: {
    dueAt?: string | null;
    warningDays: number;
}) {
    if (!dueAt) return null;

    const match = dueAt.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const dueUtcMs = match
        ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
        : (() => {
              const d = new Date(dueAt);
              return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
          })();
    const limaToday = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Lima',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date());
    const [ty, tm, td] = limaToday.split('-').map(Number);
    const todayUtcMs = Date.UTC(ty, tm - 1, td);
    const diffDays = Math.round((dueUtcMs - todayUtcMs) / (1000 * 60 * 60 * 24));

    if (diffDays < 0) {
        return (
            <span className="inline-flex items-center px-2 py-0.5 text-xs border bg-red-50 text-red-700 border-red-200">
                Atrasada ({Math.abs(diffDays)}d)
            </span>
        );
    }

    if (diffDays <= warningDays) {
        return (
            <span className="inline-flex items-center px-2 py-0.5 text-xs border bg-amber-50 text-amber-700 border-amber-200">
                Próxima a vencer ({diffDays}d)
            </span>
        );
    }
}

export function FlowTimeline({ current }: { current: ProcessStatus }) {
    const rejected = current === 'NO_SUSCRITO';
    const idx = rejected
        ? PROCESS_FLOW.indexOf('SUSCRITO')
        : PROCESS_FLOW.indexOf(current);
    const total = PROCESS_FLOW.length;

    // Llenado animado de la línea en cada cambio de estado (0 → idx)
    const [progress, setProgress] = useState(0);
    const targetIdx = idx === -1 ? 0 : idx;
    useEffect(() => {
        let raf1 = 0;
        let raf2 = 0;
        raf1 = requestAnimationFrame(() => {
            raf2 = requestAnimationFrame(() => setProgress(targetIdx));
        });
        return () => {
            cancelAnimationFrame(raf1);
            cancelAnimationFrame(raf2);
        };
    }, [targetIdx]);

    const pct = progress / total;
    const fillWidth = `calc(${pct * 100}% )`;

    const isCurrent = (i: number) => !rejected && i === idx;
    // El estado actual pulsa solo si hay estados posteriores; el último (final)
    // se muestra como completado con check, sin animación infinita.
    const isCurrentAnimated = (i: number) =>
        isCurrent(i) && i !== total - 1;
    const isRejectedNode = (i: number) =>
        rejected && PROCESS_FLOW[i] === 'SUSCRITO';
    const isDone = (i: number) => idx !== -1 && i <= idx;

    return (
        <div className="overflow-x-auto pb-1">
            <div
                className="relative flex w-full items-start min-w-[640px] py-3 sm:py-4"
                role="list"
                aria-label="Progreso del proceso"
            >
                {/* Pista base */}
                <div className="absolute left-[5%] right-[5%] top-5 sm:top-6 h-1 rounded-full bg-gray-200" />

                {/* Línea de progreso animada */}
                <div
                    className="absolute left-[5%] top-5 sm:top-6 h-1 overflow-hidden rounded-full transition-[width] duration-1000 ease-out"
                    style={{ width: fillWidth }}
                >
                    <div
                        className={`h-full w-full ${
                            rejected
                                ? 'bg-red-500'
                                : 'bg-primary'
                        }`}
                    />
                </div>

                {PROCESS_FLOW.map((status, i) => {
                    const label = PROCESS_STATUS_LABELS[status];
                    const dotCls = isRejectedNode(i)
                        ? 'border-red-500 bg-red-50 text-red-600'
                        : isCurrentAnimated(i)
                          ? 'border-gold bg-gold text-white shadow-[0_0_0_4px_rgba(223,159,31,0.25)]'
                          : isDone(i)
                            ? 'border-primary bg-primary text-white'
                            : 'border-gray-300 bg-white text-gray-300';

                    const labelCls = isRejectedNode(i)
                        ? 'text-red-600 font-medium'
                        : isCurrent(i)
                          ? 'text-primary-deep font-semibold'
                          : isDone(i)
                            ? 'text-gray-700'
                            : 'text-gray-400';

                    return (
                        <div
                            key={status}
                            role="listitem"
                            className="flex flex-1 min-w-0 flex-col items-center gap-1.5 px-1 sm:gap-2"
                        >
                            <span
                                className={`relative z-10 flex h-5 w-5 items-center justify-center rounded-full border-2 transition-colors duration-300 animate-pop ${dotCls}`}
                                style={{ animationDelay: `${i * 60}ms` }}
                            >
                                {isRejectedNode(i) && (
                                    <Ban className="h-2.5 w-2.5 text-red-600" />
                                )}
                                {isCurrentAnimated(i) && (
                                    <>
                                        <span className="absolute inset-0 rounded-full bg-gold/60 animate-ping-soft" />
                                        <span className="h-1.5 w-1.5 rounded-full bg-white" />
                                    </>
                                )}
                                {!isCurrentAnimated(i) &&
                                    !isRejectedNode(i) &&
                                    isDone(i) && (
                                        <Check className="h-2.5 w-2.5 text-white" />
                                    )}
                            </span>
                            <span
                                className={`w-full truncate text-center text-[11px] leading-tight sm:text-xs transition-colors ${labelCls}`}
                                title={label}
                            >
                                {label}
                            </span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export function SectionCard({
    title,
    icon: Icon,
    action,
    children,
}: {
    title: string;
    icon: LucideIcon;
    action?: ReactNode;
    children: ReactNode;
}) {
    return (
        <div className="border border-gray-200 bg-white shadow-sm overflow-hidden flex flex-col">
            <div className="bg-surface border-b border-gray-200 px-4 sm:px-6 py-3.5 sm:py-4 flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-700 flex items-center gap-2">
                    <Icon className="h-4 w-4 text-gold shrink-0" />
                    {title}
                </h2>
                {action}
            </div>
            <div className="p-4 sm:p-6 flex flex-col flex-1">{children}</div>
        </div>
    );
}

/**
 * Paleta del encabezado y del icono de cada modal.
 *
 * `gold` es el amarillo institucional de la marca: el fondo usa un tinte
 * claro del token para no competir con el contenido y el texto del título
 * se mantiene oscuro porque `text-gold` (#df9f1f) sobre blanco solo alcanza
 * 2.8:1 y no cumpliría el mínimo AA de WCAG para texto normal.
 */
const TONE_CLS = {
    default: {
        header: 'bg-surface border-gray-200',
        title: 'text-gray-700',
        icon: 'text-gold',
    },
    red: {
        header: 'bg-red-50 border-red-200',
        title: 'text-red-700',
        icon: 'text-red-600',
    },
    green: {
        header: 'bg-green-50 border-green-200',
        title: 'text-green-700',
        icon: 'text-green-600',
    },
    gold: {
        header: 'bg-gold/10 border-gold/40',
        title: 'text-gray-800',
        icon: 'text-gold-dark',
    },
} as const;

export function ModalShell({
    title,
    icon: Icon,
    tone = 'default',
    size = 'md',
    children,
    footer,
}: {
    title: string;
    icon?: LucideIcon;
    tone?: keyof typeof TONE_CLS;
    size?: 'md' | 'lg' | '2xl';
    children: ReactNode;
    footer: ReactNode;
}) {
    const width =
        size === '2xl'
            ? 'max-w-2xl max-h-[90dvh]'
            : size === 'lg'
              ? 'max-w-lg max-h-[90dvh]'
              : 'max-w-md max-h-[90dvh]';

    const toneCls = TONE_CLS[tone];

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4">
            <div
                className={`bg-white border border-gray-200 shadow-xl ${width} w-full flex flex-col`}
            >
                <div className={`${toneCls.header} border-b px-4 sm:px-6 py-3.5 sm:py-4 flex items-center gap-2 shrink-0`}>
                    {Icon && <Icon className={`h-4 w-4 shrink-0 ${toneCls.icon}`} />}
                    <h2 className={`text-sm font-semibold uppercase tracking-wider ${toneCls.title}`}>
                        {title}
                    </h2>
                </div>
                <div className="overflow-y-auto flex-1">{children}</div>
                <div className="flex flex-wrap justify-end gap-2 sm:gap-3 px-4 sm:px-6 py-3.5 sm:py-4 border-t border-gray-200 bg-surface shrink-0">
                    {footer}
                </div>
            </div>
        </div>
    );
}

/**
 * Destinos de la navegación guiada: tras cruzar de ETAPA, la app lleva al
 * apartado correspondiente del flujo (sin obligar a usar el sidebar).
 *
 *  - Fin de E1 (propuesta → Rectorado)      → /registro/:id   (E2, decisión)
 *  - Inicio de E3 (publicado → seguimiento) → /seguimiento/:id (E3)
 *  - Fin de E3 (seguimiento concluido)      → /convenios/:id   (ficha final)
 */
export const NEXT_STAGE_DESTINATION = (id: number) => ({
    toRegistro: `/registro/${id}`,
    toSeguimiento: `/seguimiento/${id}`,
    toConvenio: `/convenios/${id}`,
});

/**
 * Selector de archivo con etiquetas en español.
 *
 * El `<input type="file">` nativo rotula su botón según el idioma del
 * navegador ("Choose File" / "No file chosen"), no según la locale de la app,
 * así que en una estación configurada en inglés el formulario queda en
 * inglés. Se oculta el input y se dibuja un botón propio, que además permite
 * bloquear la interacción mientras la operación está en curso.
 */
export function FilePicker({
    file,
    onSelect,
    accept,
    disabled,
    label = 'Seleccionar archivo',
}: {
    file: File | null;
    onSelect: (file: File | null) => void;
    accept?: string;
    disabled?: boolean;
    label?: string;
}) {
    const inputRef = useRef<HTMLInputElement>(null);

    return (
        <>
            <input
                ref={inputRef}
                type="file"
                accept={accept}
                onChange={(e) => onSelect(e.target.files?.[0] ?? null)}
                className="hidden"
            />
            <button
                type="button"
                onClick={() => inputRef.current?.click()}
                disabled={disabled}
                className="w-full inline-flex items-center justify-center gap-2 border border-dashed border-gray-300 bg-gray-50 px-4 py-3 text-sm text-gray-700 hover:border-gold hover:text-gold transition-colors disabled:opacity-50"
            >
                <FileText className="h-4 w-4" />
                {file ? 'Cambiar archivo' : label}
            </button>
            {file && (
                <p className="mt-1 text-xs text-gray-500 truncate">{file.name}</p>
            )}
        </>
    );
}

/**
 * Fila expandible reutilizable para una solicitud de opinión (Etapa 1 y Adendas).
 */
export function OpinionRequestRow({
    request,
    expanded,
    onToggle,
    extraBadge,
    subline,
    actions,
    detail,
}: {
    request: OpinionRequest;
    expanded: boolean;
    onToggle: () => void;
    extraBadge?: ReactNode;
    subline?: ReactNode;
    actions?: ReactNode;
    detail?: ReactNode;
}) {
    return (
        <div className="py-4">
            <div
                role="button"
                tabIndex={0}
                aria-expanded={expanded}
                aria-controls={`opinion-${request.id}`}
                className="flex flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-3 cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold"
                onClick={onToggle}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onToggle();
                    }
                }}
            >
                <OpinionStatusIcon
                    status={request.status}
                    sentAt={request.sent_at}
                    responded={Boolean(request.response_date)}
                />
                <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-sm text-gray-800">
                            {request.dependencias?.name ?? 'Dependencia'}
                        </span>
                        {extraBadge}
                    </div>
                    {subline}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2 w-full sm:w-auto">
                    {actions}
                    {expanded ? (
                        <ChevronUp className="h-4 w-4 text-gray-400 shrink-0" />
                    ) : (
                        <ChevronDown className="h-4 w-4 text-gray-400 shrink-0" />
                    )}
                </div>
            </div>

            {expanded && (
                <div
                    id={`opinion-${request.id}`}
                    className="mt-3 ml-0 sm:ml-6 p-3 sm:p-4 bg-surface border border-gray-200 text-sm space-y-2"
                >
                    {detail}
                </div>
            )}
        </div>
    );
}
