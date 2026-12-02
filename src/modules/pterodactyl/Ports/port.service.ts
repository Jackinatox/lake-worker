import { Injectable } from '@nestjs/common';
import { LoggerService } from 'src/core/logger.service';
import { PterodactylPrismaService } from 'src/core/pterodactyl-prisma.service';
import { LogType } from 'src/generated/prisma/client';
import {
  GAME_PORT_CONFIG,
  GamePortConfig,
  getGamePortConfig,
} from './game-ports';

interface ServerPortsAllocation {
  id: number;
  ip: string;
  ip_alias: string | null;
  port: number;
  notes: string | null;
  is_default: boolean;
}

interface ServerPortsResponse {
  object: 'server_ports';
  attributes: {
    allocation_limit: number | null;
    allocations: ServerPortsAllocation[];
    environment: Record<string, string>;
  };
}

/** Body of the panel's `POST /api/application/servers/{id}/ports` (ptPanel fork). */
export interface ServerPortsRequest {
  count: number;
  consecutive: boolean;
  primary_notes: string;
  ports: { notes: string; env_variable: string | null }[];
}

interface PortConfigurationResult {
  success: boolean;
  allocations: number;
  portsConfigured: string[];
  error?: string;
  attemptsMade?: number;
}

/** An error that retrying will not fix: a bad request, or a node out of ports. */
class PermanentPortError extends Error {}

/** The panel's 503 when the server's node cannot supply the requested ports. */
const NO_FREE_PORTS_CODE = 'NoFreePortsAvailableException';

/**
 * Pulls the first error out of the panel's JSON:API error body, falling back
 * to the raw text when the body is not JSON (e.g. a proxy error page).
 */
export function parsePanelError(body: string): {
  code?: string;
  detail: string;
} {
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const parsed: { errors?: { code?: string; detail?: string }[] } =
      JSON.parse(body);
    const errors = parsed.errors ?? [];
    if (errors.length > 0) {
      return {
        code: errors[0].code,
        detail: errors.map((e) => e.detail ?? e.code ?? '').join('; '),
      };
    }
  } catch {
    // Not JSON.
  }
  return { detail: body };
}

export const PRIMARY_PORT_NOTES = 'Primary Game Port';

/** Translates a game's port layout into the request the panel endpoint expects. */
export function buildServerPortsRequest(
  config: GamePortConfig,
): ServerPortsRequest {
  return {
    count: config.requiredAllocations,
    consecutive: Boolean(config.requiresConsecutivePorts),
    primary_notes: PRIMARY_PORT_NOTES,
    ports: config.ports
      .filter((port) => port.isSecondary)
      .map((port) => ({
        notes: port.notes,
        env_variable: port.envVar ?? null,
      })),
  };
}

@Injectable()
export class PterodactylPortService {
  private readonly pterodactylUrl = process.env.PTERODACTYL_URL;
  private readonly pterodactylApiKey = process.env.PTERODACTYL_API_KEY;

  constructor(
    private readonly ptPrisma: PterodactylPrismaService,
    private readonly logger: LoggerService,
  ) {}

  /**
   * Shared attribution for this service. The game server and user ids come
   * from the ambient log context opened by the caller (provisioning, the
   * ports controller, or a game change), not from arguments here.
   */
  private base() {
    return {
      component: PterodactylPortService.name,
      logType: LogType.GAME_SERVER,
    } as const;
  }

  /**
   * Gives the server the ports its game needs: allocations (consecutive if
   * required), notes, the startup variables holding the port numbers, and an
   * allocation limit high enough for them.
   *
   * Uses the Application API, which unlike the client API is not blocked while
   * the server is still installing. The panel does the work in one locked
   * transaction, so concurrent servers never race for the same port.
   */
  async correctPorts(
    ptServerId: string,
    gameSlug: string,
    maxRetries: number = 3,
  ): Promise<PortConfigurationResult> {
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const result = await this.configureServerPorts(ptServerId, gameSlug);
        return { ...result, attemptsMade: attempt };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error('Unknown error');

        if (error instanceof PermanentPortError) {
          break;
        }

        this.logger.warn(
          `Port configuration attempt ${attempt}/${maxRetries} failed for server ${ptServerId}: ${lastError.message}`,
          {
            ...this.base(),
            ptServerId,
            gameSlug,
            attempt,
            maxRetries,
            error: lastError,
          },
        );

        if (attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
        }
      }
    }

    this.logger.error(`Port configuration failed for server ${ptServerId}`, {
      ...this.base(),
      ptServerId,
      gameSlug,
      maxRetries,
      error: lastError,
    });

    return {
      success: false,
      allocations: 0,
      portsConfigured: [],
      error: lastError?.message || 'Unknown error',
    };
  }

  private async configureServerPorts(
    ptServerId: string,
    gameSlug: string,
  ): Promise<Omit<PortConfigurationResult, 'attemptsMade'>> {
    if (!(gameSlug in GAME_PORT_CONFIG)) {
      this.logger.warn(
        `No port configuration found for game slug: ${gameSlug}, using default (1 allocation, no extra ports)`,
        { ...this.base(), ptServerId, gameSlug },
      );
    }

    const body = buildServerPortsRequest(getGamePortConfig(gameSlug));
    const panelId = await this.resolvePanelId(ptServerId);

    const response = await fetch(
      `${this.pterodactylUrl}/api/application/servers/${panelId}/ports`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.pterodactylApiKey}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );

    if (!response.ok) {
      const { code, detail } = parsePanelError(await response.text());
      const message = `Failed to configure ports: ${response.status} ${code ?? response.statusText} - ${detail}`;
      // 429 is a rate limit and worth retrying; any other 4xx is not, and
      // neither is a node that has run out of ports.
      const permanent =
        (response.status >= 400 &&
          response.status < 500 &&
          response.status !== 429) ||
        code === NO_FREE_PORTS_CODE;
      throw permanent ? new PermanentPortError(message) : new Error(message);
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const data: ServerPortsResponse = await response.json();
    const { allocations, environment } = data.attributes;

    const portsConfigured = Object.entries(environment).map(
      ([name, port]) => `${name}=${port}`,
    );

    this.logger.log(
      `Port configuration completed for server ${ptServerId}. Allocations: ${allocations.length}, Ports configured: ${portsConfigured.length}`,
      {
        ...this.base(),
        ptServerId,
        gameSlug,
        allocations: allocations.map((a) => a.port),
        allocationLimit: data.attributes.allocation_limit,
        portsConfigured,
      },
    );

    return {
      success: true,
      allocations: allocations.length,
      portsConfigured,
    };
  }

  /** The Application API is keyed by the panel's numeric id, not the short identifier. */
  private async resolvePanelId(ptServerId: string): Promise<number> {
    const server = await this.ptPrisma.servers.findUnique({
      where: { uuidShort: ptServerId },
      select: { id: true },
    });

    if (!server) {
      throw new PermanentPortError(
        `Server ${ptServerId} not found in panel database`,
      );
    }
    return server.id;
  }
}
