import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Импорт движка обязан сам наполнить реестр — без ручного вызова registerAllTools().
import '../../src/lib/agent/engine';
import { listTools } from '../../src/lib/agent/registry';
import { agentTools } from '../../src/lib/agent/tools/index';
import { LOAD_TOOL_DOMAIN_NAME } from '../../src/lib/topics';

function collectLeafStrings(node: unknown, path = ''): Array<{ path: string; value: string }> {
  if (typeof node === 'string') return [{ path, value: node }];
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => collectLeafStrings(item, `${path}[${index}]`));
  }
  if (node && typeof node === 'object') {
    return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
      collectLeafStrings(value, path ? `${path}.${key}` : key),
    );
  }
  return [];
}

describe('agent boot path', () => {
  it('registers all declared tools on module import', () => {
    const tools = listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.length).toBe(agentTools.length);
    const names = new Set(tools.map((t) => t.name));
    expect(names.has('list_skills')).toBe(true);
    expect(names.has('manage_routines')).toBe(true);
    expect(names.has('read_skill')).toBe(true);
    expect(names.has('draft_skill')).toBe(true);
    expect(names.has('delete_budget')).toBe(true);
    expect(names.has('get_budget_plan')).toBe(true);
    expect(names.has('get_settings')).toBe(true);
    expect(names.has('update_settings')).toBe(true);
    expect(names.has('create_account')).toBe(true);
    expect(names.has(LOAD_TOOL_DOMAIN_NAME)).toBe(false);
  });

  it('no locale string leaks a raw tool name from agentTools or load_tool_domain', () => {
    const toolNames = [LOAD_TOOL_DOMAIN_NAME, ...agentTools.map((t) => t.name)];
    const pattern = new RegExp(`\\b(${toolNames.join('|')})\\b`);
    const localesDir = join(__dirname, '..', '..', 'locales');
    const leaks: string[] = [];

    for (const locale of ['ru', 'en', 'sr', 'ja'] as const) {
      const json = JSON.parse(readFileSync(join(localesDir, `${locale}.json`), 'utf8')) as unknown;
      for (const { path, value } of collectLeafStrings(json)) {
        const match = value.match(pattern);
        if (match) {
          leaks.push(`${locale}.json:${path} -> ${match[1]}`);
        }
      }
    }

    expect(leaks).toEqual([]);
  });
});
