// W-3679: in CI three jest processes and Postgres share one runner, and a stall can pass Prisma's 2 s default for
// STARTING a transaction (P2028 "Unable to start a transaction in the given time"), failing a test at random.
// Every client a DB spec builds (PrismaService included) waits 10 s here. Product code keeps its own values.
const prisma = require("@prisma/client");

prisma.PrismaClient = class extends prisma.PrismaClient {
  constructor(options) {
    super({ transactionOptions: { maxWait: 10_000 }, ...options });
  }
};
