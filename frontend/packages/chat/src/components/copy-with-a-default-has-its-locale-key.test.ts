/**
 * COPY A COMPONENT WRITES WITH A `defaultValue` HAS ITS KEY IN THE LOCALE FILE, so a translation has a key to translate and
 * the English fallback in the code is never the only place the words live. Each key here was once read only from its
 * `defaultValue`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import en from '@ae/shared/locales/en.json';

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
const lookup = (key: string): unknown => key.split('.').reduce<unknown>((o, p) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[p] : undefined), en);

/** The `defaultValue` a component passes with `key`, read from its source. */
function defaultTextOf(source: string, key: string): string | null {
  const at = source.indexOf(`t('${key}'`);
  if (at < 0) return null;
  const m = /defaultValue:\s*'([^']*)'/.exec(source.slice(at, at + 400));
  return m ? m[1] : null;
}

describe('copy written with a default', () => {
  it.each([
    ['membersPanel.battle.confirmDisable', './ChannelMembersPanel.tsx'],
    ['drift.openConversation', './ConversationInterface.tsx'],
  ])('%s is in the locale file, in the words the component falls back to', (key, file) => {
    const fallback = defaultTextOf(read(file), key);
    expect(fallback).not.toBeNull();
    expect(lookup(key)).toBe(fallback);
  });
});
