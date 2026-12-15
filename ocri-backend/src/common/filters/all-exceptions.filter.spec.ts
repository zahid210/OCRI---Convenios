import { ArgumentsHost, BadRequestException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter } from './all-exceptions.filter';

describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;

  const makeHost = (method = 'POST', url = '/api/test') => {
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const response = { headersSent: false, status };
    const request = { method, originalUrl: url, headers: {} };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => request,
      }),
    } as unknown as ArgumentsHost;
    return { host, status, json };
  };

  const prismaError = (code: string) =>
    new Prisma.PrismaClientKnownRequestError(`Prisma ${code}`, {
      code,
      clientVersion: '7.10.1',
    });

  beforeEach(() => {
    filter = new AllExceptionsFilter();
  });

  it('mantiene el formato estándar de HttpException', () => {
    const { host, status, json } = makeHost();
    filter.catch(new BadRequestException('Dato inválido'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith({
      statusCode: HttpStatus.BAD_REQUEST,
      message: 'Dato inválido',
      error: 'Bad Request',
    });
  });

  it('mapea P2002 a 409 Conflict sin exponer detalles internos', () => {
    const { host, status, json } = makeHost('POST', '/api/institutions');
    filter.catch(prismaError('P2002'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(json).toHaveBeenCalledWith({
      statusCode: HttpStatus.CONFLICT,
      error: 'Conflict',
      message: 'Ya existe un registro con el mismo valor único.',
    });
  });

  it('mapea P2003 a 409 Conflict en DELETE y 400 Bad Request en escritura', () => {
    const del = makeHost('DELETE', '/api/institutions/5');
    filter.catch(prismaError('P2003'), del.host);
    expect(del.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(del.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
      }),
    );

    const post = makeHost('POST', '/api/agreements');
    filter.catch(prismaError('P2003'), post.host);
    expect(post.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(post.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
      }),
    );
  });

  it('mapea P2025 a 404 Not Found', () => {
    const { host, status, json } = makeHost('PATCH', '/api/agreements/999');
    filter.catch(prismaError('P2025'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(json).toHaveBeenCalledWith({
      statusCode: HttpStatus.NOT_FOUND,
      error: 'Not Found',
      message: 'El registro solicitado no existe.',
    });
  });

  it('mapea P2028 a 503 Service Unavailable', () => {
    const { host, status, json } = makeHost('POST', '/api/process/1/register');
    filter.catch(prismaError('P2028'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
    expect(json).toHaveBeenCalledWith({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      error: 'Service Unavailable',
      message:
        'La operación en la base de datos excedió el tiempo de espera. Intente nuevamente.',
    });
  });

  it('devuelve 500 genérico para códigos Prisma no mapeados u otros errores', () => {
    const { host, status, json } = makeHost('GET', '/api/test');
    filter.catch(prismaError('P2099'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Error interno del servidor',
    });
  });
});
