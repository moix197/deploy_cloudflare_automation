import { backfillManifests, exportManifests, pruneManifests, verifyManifests } from '../../lib/sharded/manifestMigration.js';
import { useManifestStore } from '../../lib/sharded/manifestSwitch.js';
import { shardedContext } from '../../lib/sharded/shardedDeploy.js';
import { CliError } from '../../errors.js';

const SUBCOMMANDS = { backfill: backfillManifests, verify: verifyManifests, export: exportManifests, prune: pruneManifests, use: useManifestStore };
const USAGE = 'usage: manifests backfill|verify|export|prune|use <d1|files> [--apply] [--d1-database <id>] [--manifests-dir <dir>]';

function parseManifestsArgs(args) {
  const [subcommand, target] = args;
  const options = { subcommand, target: subcommand === 'use' ? target : undefined, apply: args.includes('--apply') };
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--d1-database') options.databaseId = args[i + 1];
    if (args[i] === '--manifests-dir') options.manifestsDir = args[i + 1];
  }
  return options;
}

/** `manifests <subcommand>`: dry run or read only unless --apply. */
export async function manifestsCommand(args) {
  const { subcommand, target, apply, databaseId, manifestsDir } = parseManifestsArgs(args);
  const run = SUBCOMMANDS[subcommand];
  if (!run) throw new CliError(USAGE, 'UNKNOWN_COMMAND');
  const ctx = shardedContext({ databaseId, ...(manifestsDir ? { manifestsDir } : {}) });
  return run({ db: ctx.db, manifestsDir: ctx.manifestsDir, commitManifestsFn: ctx.commitManifestsFn, target, apply });
}
