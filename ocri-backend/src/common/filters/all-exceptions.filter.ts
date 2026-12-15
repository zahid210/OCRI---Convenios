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
      const mapped = this.mapPrismaError(exception.code, method);
      if (mapped) {
        return mapped;
      }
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
    code: string,
    method?: string,
  ): { status: number; body: ErrorBody } | null {
    switch (code) {
      case 'P2002':
        return {
          status: HttpStatus.CONFLICT,
          body: {
            statusCode: HttpStatus.CONFLICT,
            error: 'Conflict',
            message: 'Ya existe un registro con el mismo valor único.',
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

  private describe(exception: unknown): string {
    if (exception instanceof Error) return exception.message;
    return String(exception);
  }

  private requestId(request?: Request): string | undefined {
    const header = request?.headers?.['x-request-id'];
    return Array.isArray(header) ? header[0] : header;
  }
}
