const connect = jest.fn();
const duplicate = jest.fn();
jest.mock("ioredis", () => ({
  Redis: jest.fn().mockImplementation(() => ({ connect, duplicate, on: jest.fn() })),
}));
jest.mock("@socket.io/redis-adapter", () => ({ createAdapter: jest.fn(() => "REDIS_ADAPTER") }));
jest.mock("@nestjs/platform-socket.io", () => ({
  IoAdapter: class {
    createIOServer() {
      return { adapter: jest.fn() };
    }
  },
}));

import { RedisIoAdapter } from "./redis-io.adapter";

function make() {
  const app = { get: () => ({ get: () => undefined }) } as never;
  return new RedisIoAdapter(app);
}

describe("RedisIoAdapter (B341)", () => {
  beforeEach(() => {
    connect.mockReset().mockResolvedValue(undefined);
    duplicate.mockReset().mockReturnValue({ connect, on: jest.fn() });
  });

  it("attaches the Redis adapter once connectToRedis() has resolved", async () => {
    const adapter = make();
    await adapter.connectToRedis();
    const server = adapter.createIOServer(0);
    expect(server.adapter).toHaveBeenCalledWith("REDIS_ADAPTER");
  });

  it("falls back to the in-memory adapter when Redis cannot connect", async () => {
    connect.mockRejectedValue(new Error("down"));
    const adapter = make();
    await expect(adapter.connectToRedis()).resolves.toBeUndefined();
    expect(adapter.createIOServer(0).adapter).not.toHaveBeenCalled();
  });
});
