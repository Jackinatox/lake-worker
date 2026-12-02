import { Test, TestingModule } from '@nestjs/testing';
import { PterodactylPrismaService } from 'src/core/pterodactyl-prisma.service';
import { loggingTestProviders } from 'src/core/testing/logging.testing';
import { GAME_PORT_CONFIG } from './game-ports';
import {
  buildServerPortsRequest,
  parsePanelError,
  PRIMARY_PORT_NOTES,
  PterodactylPortService,
} from './port.service';

describe('buildServerPortsRequest', () => {
  it('maps a game with an env var port', () => {
    expect(buildServerPortsRequest(GAME_PORT_CONFIG.satisfactory)).toEqual({
      count: 2,
      consecutive: false,
      primary_notes: PRIMARY_PORT_NOTES,
      ports: [
        { notes: 'Satisfactory Reliable Port', env_variable: 'RELIABLE_PORT' },
      ],
    });
  });

  it('maps a game that needs consecutive ports', () => {
    expect(buildServerPortsRequest(GAME_PORT_CONFIG.valheim)).toEqual({
      count: 2,
      consecutive: true,
      primary_notes: PRIMARY_PORT_NOTES,
      ports: [{ notes: 'Reliable Valheim port', env_variable: null }],
    });
  });

  it('maps a single-port game', () => {
    expect(buildServerPortsRequest(GAME_PORT_CONFIG.minecraft)).toEqual({
      count: 1,
      consecutive: false,
      primary_notes: PRIMARY_PORT_NOTES,
      ports: [],
    });
  });
});

describe('parsePanelError', () => {
  it('reads the code and joins every detail', () => {
    expect(
      parsePanelError(
        JSON.stringify({
          errors: [
            {
              code: 'ValidationException',
              detail: 'The count field is required.',
            },
            {
              code: 'ValidationException',
              detail: 'The ports field must be an array.',
            },
          ],
        }),
      ),
    ).toEqual({
      code: 'ValidationException',
      detail: 'The count field is required.; The ports field must be an array.',
    });
  });

  it('falls back to the raw body when it is not JSON', () => {
    expect(parsePanelError('<html>Bad Gateway</html>')).toEqual({
      detail: '<html>Bad Gateway</html>',
    });
  });
});

describe('PterodactylPortService', () => {
  let service: PterodactylPortService;
  const findUnique = jest.fn();
  const fetchMock = jest.fn();

  const okResponse = {
    ok: true,
    json: () =>
      Promise.resolve({
        object: 'server_ports',
        attributes: {
          allocation_limit: 2,
          allocations: [
            {
              id: 1,
              ip: '10.0.0.1',
              ip_alias: null,
              port: 7777,
              notes: PRIMARY_PORT_NOTES,
              is_default: true,
            },
            {
              id: 2,
              ip: '10.0.0.1',
              ip_alias: null,
              port: 8888,
              notes: 'Satisfactory Reliable Port',
              is_default: false,
            },
          ],
          environment: { RELIABLE_PORT: '8888' },
        },
      }),
  };

  const errorResponse = (status: number) => ({
    ok: false,
    status,
    statusText: 'Error',
    text: () => Promise.resolve('{"errors":[]}'),
  });

  beforeEach(async () => {
    jest.useFakeTimers();
    findUnique.mockReset().mockResolvedValue({ id: 42 });
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PterodactylPortService,
        {
          provide: PterodactylPrismaService,
          useValue: { servers: { findUnique } },
        },
        ...loggingTestProviders,
      ],
    }).compile();

    service = module.get<PterodactylPortService>(PterodactylPortService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('configures the ports with one Application API call', async () => {
    fetchMock.mockResolvedValue(okResponse);

    const result = await service.correctPorts('abcd1234', 'satisfactory');

    expect(findUnique).toHaveBeenCalledWith({
      where: { uuidShort: 'abcd1234' },
      select: { id: true },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/application\/servers\/42\/ports$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(
      buildServerPortsRequest(GAME_PORT_CONFIG.satisfactory),
    );
    expect(result).toEqual({
      success: true,
      allocations: 2,
      portsConfigured: ['RELIABLE_PORT=8888'],
      attemptsMade: 1,
    });
  });

  it('does not retry when the panel rejects the request', async () => {
    fetchMock.mockResolvedValue(errorResponse(400));

    const result = await service.correctPorts('abcd1234', 'satisfactory');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Failed to configure ports: 400/);
  });

  it('reports a node out of ports with the panel message and does not retry', async () => {
    const detail =
      'Node "de-fra-1" (id 3) has 0 free ports on 10.0.0.1, but server abcd1234 needs 1 more to reach 2.';
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      text: () =>
        Promise.resolve(
          JSON.stringify({
            errors: [
              { code: 'NoFreePortsAvailableException', status: '503', detail },
            ],
          }),
        ),
    });

    const result = await service.correctPorts('abcd1234', 'satisfactory');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      `Failed to configure ports: 503 NoFreePortsAvailableException - ${detail}`,
    );
  });

  it('does not call the panel when the server is unknown', async () => {
    findUnique.mockResolvedValue(null);

    const result = await service.correctPorts('abcd1234', 'satisfactory');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
  });

  it('retries server errors', async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(500))
      .mockResolvedValueOnce(okResponse);

    const pending = service.correctPorts('abcd1234', 'satisfactory');
    await jest.runAllTimersAsync();
    const result = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ success: true, attemptsMade: 2 });
  });
});
