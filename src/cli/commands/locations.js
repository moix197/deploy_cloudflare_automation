import { CliError } from '../../errors.js';
import { syncLocations } from '../../lib/sharded/locationSync.js';
import { shardedContext } from '../../lib/sharded/shardedDeploy.js';

/** `locations sync`: read only unless --apply. */
export async function locationsCommand(args) {
  if (args[0] !== 'sync') throw new CliError('usage: locations sync [--apply] [--d1-database <id>]', 'UNKNOWN_COMMAND');
  const database = args.indexOf('--d1-database');
  const databaseId = database === -1 ? undefined : args[database + 1];
  return syncLocations(shardedContext({ databaseId }), { apply: args.includes('--apply') });
}
