import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';

interface ErrorBody {
  statusCode: number;
  message: string | string[];
  error?: string;
}

/** A partir de este código el error es de servidor: se registra con stack. */
const SERVER_ERROR_MIN_STATUS = 500;

/**
 * En producción no se registran los 4xx (validaciones, 401 de polling con
 * sesión vencida) para no inundar el log; en desarrollo sí ayudan a depurar.
 */
const LOG_CLIENT_ERRORS = process.env.NODE_ENV !== 'production';

/**
 * Filtro global de excepciones.
 *
 * Mantiene EXACTAMENTE la forma de error por defecto de Nest
 * (`{ statusCode, message, error? }`) para no romper a los clientes que ya la
 * consumen, y añade lo que faltaba: logging con contexto para los 5xx (con
 * stack) y para los 4xx en desarrollo (sin stack). El identificador de la
 * petición va en la cabecera `X-Request-Id` (y queda en el log), no en el
 * cuerpo, para no alterar el contrato existente.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exception');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const method = request?.method ?? '-';
    const { status, body } = this.toErrorBody(exception, method);
    const url = request?.originalUrl ?? request?.url ?? '-';
    const requestId = this.requestId(request);
    const context = `${method} ${url} -> ${status}${requestId ? ` [${requestId}]` : ''}`;

    if (status >= SERVER_ERROR_MIN_STATUS) {
      const stack = exception instanceof Error ? exception.stack : undefined;
      this.logger.error(`${context}: ${this.describe(exception)}`, stack);
    } else if (LOG_CLIENT_ERRORS) {
      this.logger.debug(`${context}: ${this.describe(exception)}`);
    }

    if (response && !response.headersSent) {
      response.status(status).json(body);
    }
  }

  private toErrorBody(
    exception: unknown,
    method?: string,
  ): { status: number; body: ErrorBody } {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === 'string') {
        return { status, body: { statusCode: status, message: res } };
      }
      const obj = res as Record<string, unknown>;
      return {
        status,
        body: {
          statusCode: status,
          message:
            (obj.message as string | string[] | undefined) ?? exception.message,
          error: obj.error as string | undefined,
        },
      };
    }

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      const mapped = this.mapPrismaError(exception, method);
      if (mapped) {
        return mapped;
      }
    }

    const storageMapped = this.mapStorageError(exception);
    if (storageMapped) {
      return storageMapped;
    }

    // Error no controlado: no se filtra al cliente el mensaje interno.
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: {
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Error interno del servidor',
      },
    };
  }

  private mapPrismaError(
    exception: Prisma.PrismaClientKnownRequestError,
    method?: string,
  ): { status: number; body: ErrorBody } | null {
    switch (exception.code) {
      case 'P2002':
        return {
          status: HttpStatus.CONFLICT,
          body: {
            statusCode: HttpStatus.CONFLICT,
            error: 'Conflict',
            message: this.uniqueViolationMessage(exception),
          },
        };
      case 'P2003':
        if (method?.toUpperCase() === 'DELETE') {
          return {
            status: HttpStatus.CONFLICT,
            body: {
              statusCode: HttpStatus.CONFLICT,
              error: 'Conflict',
              message:
                'No se puede eliminar el registro porque tiene otros registros asociados.',
            },
          };
        }
        return {
          status: HttpStatus.BAD_REQUEST,
          body: {
            statusCode: HttpStatus.BAD_REQUEST,
            error: 'Bad Request',
            message: 'La referencia indicada no existe o no es válida.',
          },
        };
      case 'P2004':
      case 'P2039': {
        const checkMessage = this.checkConstraintMessage(exception);
        if (!checkMessage) return null;
        return {
          status: HttpStatus.BAD_REQUEST,
          body: {
            statusCode: HttpStatus.BAD_REQUEST,
            error: 'Bad Request',
            message: checkMessage,
          },
        };
      }
      case 'P2025':
        return {
          status: HttpStatus.NOT_FOUND,
          body: {
            statusCode: HttpStatus.NOT_FOUND,
            error: 'Not Found',
            message: 'El registro solicitado no existe.',
          },
        };
      case 'P2028':
        return {
          status: HttpStatus.SERVICE_UNAVAILABLE,
          body: {
            statusCode: HttpStatus.SERVICE_UNAVAILABLE,
            error: 'Service Unavailable',
            message:
              'La operación en la base de datos excedió el tiempo de espera. Intente nuevamente.',
          },
        };
      default:
        return null;
    }
  }

  private uniqueViolationMessage(
    exception: Prisma.PrismaClientKnownRequestError,
  ): string {
    const meta = exception.meta as
      | {
          modelName?: string;
          target?: string | string[];
          driverAdapterError?: {
            cause?: { constraint?: { index?: string } };
          };
        }
      | undefined;
    const indexName = meta?.driverAdapterError?.cause?.constraint?.index ?? '';
    const target = Array.isArray(meta?.target)
      ? meta.target.join(',')
      : (meta?.target ?? '');

    if (
      indexName === 'institutions_name_key' ||
      target.includes('institutions_name_key') ||
      meta?.modelName === 'institutions'
    ) {
      return 'Ya existe una institución registrada con ese nombre.';
    }
    return 'Ya existe un registro con el mismo valor único.';
  }

  private checkConstraintMessage(
    exception: Prisma.PrismaClientKnownRequestError,
  ): string | null {
    const meta = exception.meta as
      | {
          driverAdapterError?: {
            cause?: {
              originalCode?: string | number;
              code?: string | number;
              originalMessage?: string;
              message?: string;
            };
          };
        }
      | undefined;
    const cause = meta?.driverAdapterError?.cause;
    const dbCode = String(cause?.originalCode ?? cause?.code ?? '');
    const rawText = `${cause?.originalMessage ?? cause?.message ?? ''} ${exception.message}`;

    const isMariaDbCheckFailure =
      dbCode === '4025' || /CONSTRAINT\s+`?[\w-]+`?\s+failed/i.test(rawText);
    if (!isMariaDbCheckFailure) {
      return null;
    }

    if (rawText.includes('agreements_dates_check')) {
      return 'La fecha de fin no puede ser anterior a la fecha de inicio.';
    }
    if (rawText.includes('adendas_correlative_check')) {
      return 'El correlativo de la adenda debe ser mayor a cero.';
    }
    if (rawText.includes('deliverables_version_check')) {
      return 'La versión del entregable debe ser al menos 1.';
    }
    if (rawText.includes('documents_owner_exclusivity_check')) {
      return 'Un documento de entregable no puede asociarse simultáneamente a una opinión o adenda.';
    }
    return 'Los datos enviados incumplen una regla de integridad de la base de datos.';
  }

  /**
   * Mapea fallos transitorios de conectividad/timeout del cliente S3/OBS a 503
   * Service Unavailable sin exponer endpoint, bucket ni mensajes internos del SDK.
   */
  private mapStorageError(
    exception: unknown,
  ): { status: number; body: ErrorBody } | null {
    if (!exception || typeof exception !== 'object') return null;
    const err = exception as {
      name?: string;
      code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const httpStatus = err.$metadata?.httpStatusCode;
    const isTransientAwsStatus =
      typeof httpStatus === 'number' &&
      (httpStatus === 429 || httpStatus === 500 || httpStatus >= 502);
    const isTransientName =
      err.name === 'TimeoutError' ||
      err.name === 'RequestTimeout' ||
      err.name === 'ServiceUnavailable' ||
      err.name === 'SlowDown' ||
      err.name === 'NetworkingError';
    const isTransientSocketCode =
      err.code === 'ETIMEDOUT' ||
      err.code === 'ECONNREFUSED' ||
      err.code === 'ECONNRESET' ||
      err.code === 'EAI_AGAIN' ||
      err.code === 'ENOTFOUND';

    if (
      !isTransientAwsStatus &&
      !isTransientName &&
      !(isTransientSocketCode && err.$metadata !== undefined)
    ) {
      return null;
    }

    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      body: {
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        error: 'Service Unavailable',
        message:
          'El servicio de almacenamiento de documentos no está disponible temporalmente. Intente nuevamente.',
      },
    };
  }

  private describe(exception: unknown): string {
    if (exception instanceof Error) return exception.message;
    return String(exception);
  }

  private requestId(request?: Request): string | undefined {
    const header = request?.headers?.['x-request-id'];
    return Array.isArray(header) ? header[0] : header;
  }
}
