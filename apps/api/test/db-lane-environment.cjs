// W-3450: a file db-lane-sequencer.cjs splits is loaded by every shard; each shard runs every n-th test of it.
const { TestEnvironment } = require("jest-environment-node");
const { isSplit } = require("./db-lane-sequencer.cjs");

/** Marks as skipped, in file order, every test that belongs to another shard. */
function keepOwnTests(block, shard, seen = { n: 0 }) {
  for (const child of block.children) {
    if (child.type === "describeBlock") keepOwnTests(child, shard, seen);
    else if (seen.n++ % shard.shardCount !== shard.shardIndex - 1) child.mode = "skip";
  }
}

module.exports = class DbLaneEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    if (isSplit(config.projectConfig.rootDir, context.testPath))
      this.shard = config.globalConfig.shard;
  }

  handleTestEvent(event, state) {
    if (event.name === "run_start" && this.shard) keepOwnTests(state.rootDescribeBlock, this.shard);
  }
};
module.exports.keepOwnTests = keepOwnTests;
