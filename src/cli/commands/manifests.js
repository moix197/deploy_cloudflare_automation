import { backfillManifests, exportManifests, verifyManifests } from '../../lib/sharded/manifestMigration.js';
import { shardedContext } from '../../lib/sharded/shardedDeploy.js';
import { CliError } from '../../errors.js';

const SUBCOMMANDS = { backfill: backfillManifests, verify: verifyManifests, export: exportManifests };

function parseManifestsArgs(args) {
  const options = { subcommand: args[0], apply: args.includes('--apply') };
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--d1-database') options.databaseId = args[i + 1];
    if (args[i] === '--manifests-dir') options.manifestsDir = args[i + 1];
  }
  return options;
}

/** `manifests backfill|verify|export [--apply] [--d1-database <id>] [--manifests-dir <dir>]`: dry run unless --apply. */
export async function manifestsCommand(args) {
  const { subcommand, apply, databaseId, manifestsDir } = parseManifestsArgs(args);
  const run = SUBCOMMANDS[subcommand];
  if (!run) throw new CliError('usage: manifests backfill|verify|export [--apply] [--d1-database <id>] [--manifests-dir <dir>]', 'UNKNOWN_COMMAND');
  const ctx = shardedContext({ databaseId, ...(manifestsDir ? { manifestsDir } : {}) });
  return run({ db: ctx.db, manifestsDir: ctx.manifestsDir, commitManifestsFn: ctx.commitManifestsFn, apply });
}
