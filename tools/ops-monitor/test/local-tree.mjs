// Suites that spawn rf test THIS checkout's copy, never the fleet tree rf would otherwise run.
process.env.RF_OPS_TREE ??= "local";
