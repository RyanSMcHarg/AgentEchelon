/**
 * A WIDGET'S CONVERSATION CATEGORIES AND CONTACT KINDS ARE THE DEPLOYMENT'S DECLARATION, CHECKED BEFORE A BUILD BAKES
 * THEM IN (`scripts/lib/widget-declarations.cjs`, written to the widget's `.env` by `gen-frontend-env.mjs`).
 *
 * What this proves:
 *  - with nothing declared, the widget is told nothing: one section of every conversation and the general form;
 *  - the example in `deploy.config.example.json` is a declaration the check accepts;
 *  - DENY: a malformed entry is refused with every problem named, and `general` is never declared;
 *  - the `.env` line reads back as the declaration, whatever its copy holds;
 *  - the widget's core names no category and no kind of its own.
 */
import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { widgetDeclarations, widgetDeclarationLine } = require('../scripts/lib/widget-declarations.cjs');

const WIDGET = path.join(__dirname, '..', '..', 'frontend', 'packages', 'widget', 'src');
const EXAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'deploy.config.example.json'), 'utf8'));

describe('a widget declaration', () => {
  it('is empty where the deployment declares none', () => {
    expect(widgetDeclarations({})).toEqual({ categories: [], contactKinds: [], phoneConsent: null, guestNotice: null, guestSignIn: true, guestRegistration: true });
    expect(widgetDeclarations({ widgetConversationCategories: '', widgetContactKinds: '', widgetPhoneConsent: '', widgetGuestNotice: '' })).toEqual({ categories: [], contactKinds: [], phoneConsent: null, guestNotice: null, guestSignIn: true, guestRegistration: true });
    expect(widgetDeclarationLine('VITE_WIDGET_PHONE_CONSENT', null)).toBe('# VITE_WIDGET_PHONE_CONSENT - not declared');
    expect(widgetDeclarationLine('VITE_WIDGET_CONTACT_KINDS', [])).toBe('# VITE_WIDGET_CONTACT_KINDS - not declared');
  });

  it('accepts the documented example', () => {
    const { categories } = widgetDeclarations({ widgetConversationCategories: EXAMPLE._widgetConversationCategoriesExample });
    expect(categories.map((c: { id: string }) => c.id)).toEqual(['support', 'conversations', 'internal']);
    expect(widgetDeclarations({ widgetContactKinds: [{ id: 'partner', required: ['company'], labels: { note: { en: 'What would you like to build together?' } } }] }).contactKinds).toHaveLength(1);
  });

  it('a guest notice: the documented example is accepted and written as one line that reads back; DENY: unworded or off https', () => {
    const { guestNotice } = widgetDeclarations({ widgetGuestNotice: EXAMPLE._widgetGuestNoticeExample });
    expect(guestNotice.points).toHaveLength(2);
    const line = widgetDeclarationLine('VITE_WIDGET_GUEST_NOTICE', guestNotice);
    expect(JSON.parse(line.slice('VITE_WIDGET_GUEST_NOTICE='.length + 1, -1))).toEqual(guestNotice);
    expect(() => widgetDeclarations({ widgetGuestNotice: { heading: { en: 'x' }, links: [{ href: 'http://x', label: { en: 'y' } }], extra: 1 } }))
      .toThrow(/fields it does not declare: extra[\s\S]*a body, points, or both[\s\S]*links\[0\]\.href is an https address/);
  });

  it('a phone consent: the documented example is accepted and written as one line that reads back', () => {
    const { phoneConsent } = widgetDeclarations({ widgetPhoneConsent: EXAMPLE._widgetPhoneConsentExample });
    expect(phoneConsent.channels.map((c: { route: string }) => c.route)).toEqual(['sms', 'call']);
    const line = widgetDeclarationLine('VITE_WIDGET_PHONE_CONSENT', phoneConsent);
    expect(JSON.parse(line.slice('VITE_WIDGET_PHONE_CONSENT='.length + 1, -1))).toEqual(phoneConsent);
  });

  it('DENY: a phone consent on a channel a number is not reached on, twice, unworded, unversioned or linking off https is refused', () => {
    const refusal = () => widgetDeclarations({ widgetPhoneConsent: {
      version: 'V 1',
      channels: [
        { route: 'webrtc', text: { en: 'x' } },
        { route: 'sms', text: { en: 'x' } },
        { route: 'sms', text: {} },
        { route: 'call', text: { en: 'x' }, links: [{ href: 'http://example.com', label: { en: 'Terms' } }] },
      ],
    } });
    expect(refusal).toThrow(/version is/);
    expect(refusal).toThrow(/route is sms or call/);
    expect(refusal).toThrow(/"sms" is declared twice/);
    expect(refusal).toThrow(/channels\[2\]\.text is copy by language tag/);
    expect(refusal).toThrow(/href is an https address/);
    expect(() => widgetDeclarations({ widgetPhoneConsent: { version: 'v1', channels: [] } })).toThrow(/non-empty list/);
  });

  it('DENY: refuses a malformed entry, naming every problem', () => {
    const refusal = () => widgetDeclarations({
      widgetConversationCategories: [
        { id: 'Support', match: { field: 'category', equals: 'support' }, label: { en: 'Support' } },
        { id: 'nomatch', label: { en: 'x' } },
        { id: 'both', match: { field: 'category', equals: 'x', present: true }, label: { en: 'x' } },
        { id: 'unlabelled', match: { field: 'category', equals: 'y' } },
        { id: 'conversations', match: { field: 'category', equals: 'z' } },
      ],
      widgetContactKinds: [{ id: 'general' }, { id: 'partner', required: ['email', 'phone'] }, { id: 'partner', labels: { fax: { en: 'Fax' } } }],
    });
    expect(refusal).toThrow(/\[0\]\.id is/);
    expect(refusal).toThrow(/\[1\] has no match/);
    expect(refusal).toThrow(/exactly one of equals or present/);
    expect(refusal).toThrow(/is drawn, so it declares a label/);
    expect(refusal).toThrow(/is the default section and takes no match/);
    expect(refusal).toThrow(/"general" is the form every deployment has/);
    expect(refusal).toThrow(/required lists fields among role, company, note/);
    expect(refusal).toThrow(/declared twice/);
    expect(refusal).toThrow(/labels\.fax is not a field of the form/);
  });

  it('writes a line that reads back as the declaration, whatever its copy holds', () => {
    const list = [{ id: 'support', match: { field: 'category', equals: 'support' }, label: { en: "It's $1 # not a comment" } }];
    const line = widgetDeclarationLine('VITE_WIDGET_CONVERSATION_CATEGORIES', list);
    expect(line).toMatch(/^VITE_WIDGET_CONVERSATION_CATEGORIES='[^'$]*'$/);
    expect(JSON.parse(line.slice('VITE_WIDGET_CONVERSATION_CATEGORIES='.length + 1, -1))).toEqual(list);
  });

  it('the widget core names no category and no contact kind of its own', () => {
    const read = (...p: string[]) => fs.readFileSync(path.join(WIDGET, ...p), 'utf8');
    const en = JSON.parse(read('locales', 'en.json'));
    expect(Object.keys(en.widget.list.category)).toEqual(['conversations']);
    expect(Object.keys(en.widget.contact)).not.toContain('kind');
    for (const file of [['messaging', 'useConversationList.ts'], ['components', 'ConversationList.tsx'], ['components', 'ContactForm.tsx']]) {
      expect(read(...file)).not.toMatch(/'(?:admin|blog|recruiter|client)'/);
    }
  });
});

describe('a host that offers sign-up itself', () => {
  it('declares the widget shows no registration form of its own, and a declaration that is not a boolean is refused', () => {
    expect(widgetDeclarations({}).guestRegistration).toBe(true);
    expect(widgetDeclarations({ widgetGuestRegistration: false }).guestRegistration).toBe(false);
    expect(() => widgetDeclarations({ widgetGuestRegistration: 'no' })).toThrow(/widgetGuestRegistration is true or false/);
  });

  it('drops the registration path from the widget\'s upgrade paths, and keeps the sign-in path', () => {
    const gen = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'gen-frontend-env.mjs'), 'utf8');
    expect(gen).toMatch(/p === 'claim' && declarations\?\.guestRegistration === false/);
  });
});

describe('a host that offers sign-in itself', () => {
  it('declares the widget offers a visitor no Sign in of its own, and a declaration that is not a boolean is refused', () => {
    expect(widgetDeclarations({}).guestSignIn).toBe(true);
    expect(widgetDeclarations({ widgetGuestSignIn: false }).guestSignIn).toBe(false);
    expect(() => widgetDeclarations({ widgetGuestSignIn: 'no' })).toThrow(/widgetGuestSignIn is true or false/);
  });

  it('drops the visitor\'s sign-in path from the widget\'s upgrade paths, and keeps its registration', () => {
    const gen = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'gen-frontend-env.mjs'), 'utf8');
    expect(gen).toMatch(/p === 'bind' && declarations\?\.guestSignIn === false/);
  });
});
