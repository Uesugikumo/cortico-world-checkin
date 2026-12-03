// 生成 describe.json：工具/事件取自 definition.ts 的 describe，提示词正文直接读 ENV_PROMPT.md。
// 只给开发用（不进扩展包的 files）；运行需要 Node 22+ 的 --experimental-transform-types。
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CHECKIN } from '../src/definition.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const prompt = readFileSync(new URL('../src/ENV_PROMPT.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const doc = {
  tools: CHECKIN.describe.tools,
  events: CHECKIN.describe.events,
  prompts: [
    {
      key: 'worlds.checkin.envPrompt',
      title: 'Where Are You 提示词',
      role: 'envPrompt',
      content: prompt,
    },
  ],
};

// 仓库里的文本文件统一用 CRLF；JSON.stringify 只吐 LF，这里换一下再写。
const body = JSON.stringify(doc, null, 2).replace(/\n/g, '\r\n');
writeFileSync(new URL('../describe.json', import.meta.url), `${body}\r\n`, 'utf8');
console.log(`describe.json 已生成（${doc.tools.length} 个工具、${doc.events.length} 个事件）→ ${root}`);
