/**
 * The open panel keeps its edge, a border and a shadow, on every desktop page, and fills a phone's screen edge to edge. Inside the
 * frame a width query reads the frame's own width, which is narrow on a desktop too, so the phone layout follows the loader's
 * `phone=1` and never a media query on width.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { screen } from '@testing-library/react';
import { WidgetApp } from './WidgetApp';
import { renderWidget } from '../test/render';

const css = readFileSync(resolve(__dirname, '../widget.css'), 'utf8');

describe('the panel\'s edge', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('DENY: no width query takes the panel\'s border, radius or padding away', () => {
    const widthQueries = [...css.matchAll(/@media[^{]*width[^{]*\{([\s\S]*?)\n\}/g)].map((m) => m[1]);
    for (const body of widthQueries) expect(body).not.toMatch(/\.aeaw__window\s*\{[^}]*border\s*:\s*none|\.aeaw:has/);
  });

  it('the panel draws a border and a shadow', () => {
    const rule = css.match(/\n\.aeaw__window \{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/border:\s*1px solid/);
    expect(rule).toMatch(/box-shadow:/);
  });

  it('only a page the loader names a phone\'s gets the full-screen layout', () => {
    renderWidget(<WidgetApp mode="guest" deps={{}} />);
    expect(screen.getByRole('button', { name: 'Open the assistant' }).closest('.aeaw')?.classList.contains('aeaw--phone')).toBe(false);
  });

  it('a phone\'s page gets it', () => {
    window.history.replaceState(null, '', '/?phone=1');
    renderWidget(<WidgetApp mode="guest" deps={{}} />);
    expect(screen.getByRole('button', { name: 'Open the assistant' }).closest('.aeaw')?.classList.contains('aeaw--phone')).toBe(true);
  });
});
