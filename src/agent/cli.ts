import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { WindowsCollector } from '../collectors/windows-collector.ts';
import { LinuxCollector } from '../collectors/linux-collector.ts';
import { RemotePerceptionAgent } from './remote-agent.ts';

export async function main(args = process.argv.slice(2)): Promise<void> {
  const values: Record<string, string> = {}; let once = false;
  for (let i = 0; i < args.length; i++) { const key = args[i]; if (key === '--once') { once = true; continue; } if (!['--hub', '--token', '--device-id', '--name', '--max-tier', '--location'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Invalid or missing option: ${key}`); values[key] = args[++i]; }
  if (!values['--hub'] || !values['--token'] || !values['--device-id']) throw new Error('Required: --hub, --token, --device-id');
  const tier = Number(values['--max-tier'] ?? '1'); if (tier !== 1 && tier !== 2 && tier !== 3) throw new Error('--max-tier must be 1, 2, or 3');
  if (process.platform !== 'win32' && process.platform !== 'linux') throw new Error('Only Windows and Linux are supported');
  const name = values['--name'] ?? hostname(); const collector = process.platform === 'win32' ? new WindowsCollector(values['--device-id'], name) : new LinuxCollector(values['--device-id'], name);
  const agent = new RemotePerceptionAgent({ hub: values['--hub'], token: values['--token'], collector, maxTier: tier, location: values['--location'] });
  if (once) await agent.pollOnce(); else { process.once('SIGINT', () => agent.stop()); process.once('SIGTERM', () => agent.stop()); await agent.run(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error); process.exitCode = 1; });
