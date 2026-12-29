import { deploy } from '../../lib/deploy.js';
import { deploySharded } from '../../lib/sharded/shardedDeploy.js';
import { planSharded } from '../../lib/sharded/shardPlan.js';
import { CliError } from '../../errors.js';

// `--skip-stale=a,b`: the only stale neighbours this run may take offline.
export function parseSkipStale(args) {
  const flag = args.find((arg) => arg.startsWith('--skip-stale='));
  return flag ? flag.slice('--skip-stale='.length).split(',').map((slug) => slug.trim()).filter(Boolean) : [];
}

function parseDeployArgs(args) {
  const options = { sharded: args.includes('--sharded'), plan: args.includes('--plan'), skipStale: parseSkipStale(args) };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--dir') options.dir = args[i + 1];
    if (args[i] === '--slug') options.slug = args[i + 1];
    if (args[i] === '--lead-id') options.leadId = Number(args[i + 1]);
    if (args[i] === '--d1-database') options.databaseId = args[i + 1];
    if (args[i] === '--shard') options.shard = args[i + 1];
  }
  return options;
}

async function deployShardedCommand({ dir, slug, leadId, databaseId, skipStale, shard }) {
  const result = await deploySharded({ dir, slug, leadId: Number.isInteger(leadId) ? leadId : null, databaseId, skipStale, shard });
  return { status: result.status, url: result.url, slug: result.slug, shard: result.shard, files: result.files, uploaded: result.uploaded, lock: result.lock, manifest: result.manifest, location: result.location, skipped: result.skipped };
}

export async function deployCommand(args, { json } = {}) {
  const options = parseDeployArgs(args);
  if (!options.dir || !options.slug) {
    throw new CliError('deploy requires both --dir <path> and --slug <slug>', 'MISSING_ARGUMENT');
  }
  if (options.shard && !options.sharded) throw new CliError('--shard needs --sharded', 'MISSING_ARGUMENT');
  if (options.plan) {
    if (!options.sharded) throw new CliError('--plan needs --sharded', 'MISSING_ARGUMENT');
    return planSharded({ dir: options.dir, slug: options.slug, databaseId: options.databaseId, shard: options.shard });
  }
  if (options.sharded) return deployShardedCommand(options);
  const result = await deploy({ dir: options.dir, slug: options.slug });
  return { status: result.status, url: result.url, slug: result.slug };
}
