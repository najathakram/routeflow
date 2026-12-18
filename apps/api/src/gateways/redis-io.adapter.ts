import { IoAdapter } from "@nestjs/platform-socket.io";
import { Server, ServerOptions } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { INestApplication, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export class RedisIoAdapter extends IoAdapter {
  private readonly adapterLogger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;

  constructor(app: INestApplication) {
    super(app);
    const config = app.get(ConfigService);
    const rawUrl = config.get<string>("redis.url") ?? "redis://localhost:6379";
    const password = config.get<string>("redis.password") || undefined;

    const pubClient = new Redis(rawUrl, { password, lazyConnect: true });
    const subClient = pubClient.duplicate();

    // Surface Redis errors via logger so they're not silently swallowed
    pubClient.on("error", (err) => this.adapterLogger.error("Redis pub client error", err));
    subClient.on("error", (err) => this.adapterLogger.error("Redis sub client error", err));

    this.pubClient = pubClient;
    this.subClient = subClient;
  }

  private readonly pubClient: Redis;
  private readonly subClient: Redis;

  /** Await before `app.useWebSocketAdapter`: createIOServer is synchronous and reads the adapter once. */
  async connectToRedis(): Promise<void> {
    try {
      await Promise.all([this.pubClient.connect(), this.subClient.connect()]);
      this.adapterConstructor = createAdapter(this.pubClient, this.subClient);
      this.adapterLogger.log("Redis adapter connected");
    } catch (err) {
      this.adapterLogger.error(
        "Redis adapter connection failed — falling back to in-memory adapter",
        err,
      );
    }
  }

  // Must be synchronous — NestJS 11 calls .of() directly on the return value
  createIOServer(port: number, options?: ServerOptions): Server {
    const server = super.createIOServer(port, options) as Server;
    if (this.adapterConstructor) {
      server.adapter(this.adapterConstructor);
    }
    return server;
  }
}
