import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { WindowsCollector } from '../collectors/windows-collector.ts';
import { LinuxCollector } from '../collectors/linux-collector.ts';
import { SnowLumaCollector } from '../collectors/snowluma-collector.ts';
import type { ProgressiveCollector } from '../perception/types.ts';
import { RemotePerceptionAgent } from './remote-agent.ts';

const VALUE_OPTIONS = new Set([
  '--hub',
  '--token',
  '--device-id',
  '--name',
  '--max-tier',
  '--location',
  '--collector',
  '--snowluma-dir',
  '--owner-uin',
  '--window-minutes',
  '--before-count',
  '--after-count',
]);

export async function main(args = process.argv.slice(2)): Promise<void> {
  const values: Record<string, string> = {};
  let once = false;
  let includePrivate = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--once') { once = true; continue; }
    if (key === '--include-private') { includePrivate = true; continue; }
    if (!VALUE_OPTIONS.has(key) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error(`Invalid or missing option: ${key}`);
    }
    values[key] = args[++i];
  }
  if (!values['--hub'] || !values['--token'] || !values['--device-id']) {
    throw new Error('Required: --hub, --token, --device-id');
  }
  const tier = Number(values['--max-tier'] ?? '1');
  if (tier !== 1 && tier !== 2 && tier !== 3) throw new Error('--max-tier must be 1, 2, or 3');
  const mode = (values['--collector'] ?? (values['--snowluma-dir'] ? 'snowluma' : 'auto')).toLowerCase();
  const name = values['--name'] ?? (mode === 'snowluma' ? 'QQ (SnowLuma)' : hostname());
  let collector: ProgressiveCollector;
  if (mode === 'snowluma') {
    if (!values['--snowluma-dir']) throw new Error('Required for --collector snowluma: --snowluma-dir');
    collector = new SnowLumaCollector({
      deviceId: values['--device-id'],
      deviceName: name,
      snowlumaDir: values['--snowluma-dir'],
      ownerUin: values['--owner-uin'],
      windowMinutes: values['--window-minutes'] ? Number(values['--window-minutes']) : undefined,
      beforeCount: values['--before-count'] ? Number(values['--before-count']) : undefined,
      afterCount: values['--after-count'] ? Number(values['--after-count']) : undefined,
      includePrivate,
    });
  } else if (mode === 'windows' || (mode === 'auto' && process.platform === 'win32')) {
    collector = new WindowsCollector(values['--device-id'], name);
  } else if (mode === 'linux' || (mode === 'auto' && process.platform === 'linux')) {
    collector = new LinuxCollector(values['--device-id'], name);
  } else {
    throw new Error(`Unsupported collector or platform: ${mode} (${process.platform})`);
  }
  const agent = new RemotePerceptionAgent({ hub: values['--hub'], token: values['--token'], collector, maxTier: tier, location: values['--location'] });
  if (once) await agent.pollOnce(); else { process.once('SIGINT', () => agent.stop()); process.once('SIGTERM', () => agent.stop()); await agent.run(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error); process.exitCode = 1; });
