import '@angular/compiler';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DOCUMENT } from '@angular/common';
import { Injector, runInInjectionContext } from '@angular/core';
import { ThemeService } from '../src/theme.service';

// Check the actual editable palette, so future theme changes cannot silently
// reintroduce faint text or indistinguishable form controls.
const paletteSource = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
function lightColor(name: string): string {
  const block = paletteSource.split(':root[data-theme="dark"]')[0];
  const value = new RegExp(`--${name}:\\s*([^;]+);`).exec(block)?.[1].trim();
  assert.ok(value, `Missing theme variable ${name}`);
  const alias = /^var\(--([\w-]+)\)$/.exec(value);
  return alias ? lightColor(alias[1]) : value;
}
function luminance(hex: string) {
  assert.match(hex, /^#[\da-f]{6}$/i);
  const channels = [1, 3, 5].map(start => parseInt(hex.slice(start, start + 2), 16) / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
}
function contrast(foreground: string, background: string) {
  const values = [luminance(lightColor(foreground)), luminance(lightColor(background))].sort((a, b) => b - a);
  return (values[0] + .05) / (values[1] + .05);
}

test('light-mode text and status labels meet 4.5:1 contrast on their rendered surfaces', () => {
  const pairs = ['page', 'surface', 'surface-muted', 'event-blue-bg'].flatMap(background =>
    ['text', 'muted', 'subtle', 'accent', 'danger-text'].map(text => [text, background]));
  pairs.push(
    ['secondary-text', 'secondary-bg'], ['secondary-text', 'secondary-hover'],
    ['on-primary', 'primary'], ['on-primary', 'primary-hover'],
    ['on-sidebar', 'sidebar'], ['on-sidebar', 'nav-active'],
    ['on-banner', 'card-banner'], ['on-banner', 'card-date-banner'],
    ['banner-muted', 'card-banner'], ['event-blue-text', 'event-blue-header'],
    ['success-text', 'success-bg'], ['warning-text', 'warning-bg'],
    ['event-danger-text', 'event-danger-bg'], ['event-info-text', 'event-info-bg'],
    ['event-info-text', 'event-blue-bg'],
    ['neutral-text', 'neutral-bg'], ['badge-text', 'badge-bg'],
    ['booking-confirmed-text', 'booking-confirmed-bg'], ['game-date-text', 'game-date-bg'],
    ['on-destructive', 'destructive-bg'], ['on-destructive', 'destructive-hover'],
    ['google-text', 'google-bg'], ['google-text', 'google-hover'],
    ['disabled-text', 'disabled-bg']
  );
  for (const [text, background] of pairs) {
    const ratio = contrast(text, background);
    assert.ok(ratio >= 4.5, `${text} on ${background}: ${ratio.toFixed(2)}:1 (requires 4.5:1)`);
  }
});

test('light-mode input boundaries and focus rings meet 3:1 non-text contrast', () => {
  for (const surface of ['surface', 'surface-muted', 'page']) {
    for (const indicator of ['input-border', 'secondary-border', 'focus']) {
      const ratio = contrast(indicator, surface);
      assert.ok(ratio >= 3, `${indicator} on ${surface}: ${ratio.toFixed(2)}:1`);
    }
  }
  assert.ok(contrast('focus', 'focus-halo') >= 3);
});

function environment(saved: string | null, systemDark = false, blocked = false) {
  const mediaListeners = new Set<() => void>();
  const storageListeners = new Set<(event: Partial<StorageEvent>) => void>();
  const media = { matches: systemDark, addEventListener: (_: string, fn: () => void) => mediaListeners.add(fn), removeEventListener: (_: string, fn: () => void) => mediaListeners.delete(fn) };
  const storage = { getItem: () => { if (blocked) throw new Error('blocked'); return saved; }, setItem: (_: string, value: string) => { if (blocked) throw new Error('blocked'); saved = value; } };
  const window = { matchMedia: () => media, localStorage: storage, addEventListener: (_: string, fn: (event: Partial<StorageEvent>) => void) => storageListeners.add(fn), removeEventListener: (_: string, fn: (event: Partial<StorageEvent>) => void) => storageListeners.delete(fn) };
  const document = { documentElement: { dataset: {} as Record<string, string> }, defaultView: window };
  return { document, window, localStorage: storage, media, mediaListeners, storageListeners, saved: () => saved };
}
function start(env: ReturnType<typeof environment>) {
  const injector = Injector.create({ providers: [{ provide: DOCUMENT, useValue: env.document }] });
  const service = runInInjectionContext(injector, () => new ThemeService());
  return { service, destroy: () => { service.ngOnDestroy(); injector.destroy(); } };
}

test('theme follows the device until chosen, persists toggles and restores a saved preference', () => {
  const env = environment(null, true); const first = start(env);
  assert.equal(first.service.dark(), true); assert.equal(env.document.documentElement.dataset['theme'], 'dark');
  env.media.matches = false; env.mediaListeners.forEach(fn => fn()); assert.equal(first.service.dark(), false);
  first.service.toggle(); assert.equal(first.service.dark(), true); assert.equal(env.saved(), 'dark');
  env.mediaListeners.forEach(fn => fn()); assert.equal(first.service.dark(), true);
  first.destroy(); assert.equal(env.mediaListeners.size, 0); assert.equal(env.storageListeners.size, 0);
  const second = start(env); assert.equal(second.service.dark(), true); second.destroy();
});

test('theme tolerates blocked or invalid storage and synchronizes another tab or a cleared preference', () => {
  const blocked = environment(null, true, true); const first = start(blocked);
  assert.equal(first.service.dark(), true); assert.doesNotThrow(() => first.service.toggle()); assert.equal(first.service.dark(), false); first.destroy();
  const env = environment('invalid', false); const second = start(env); assert.equal(second.service.dark(), false);
  env.storageListeners.forEach(fn => fn({ key: 'unrelated', newValue: 'dark' })); assert.equal(second.service.dark(), false);
  env.storageListeners.forEach(fn => fn({ key: 'tri-city-theme', newValue: 'dark' })); assert.equal(second.service.dark(), true);
  env.storageListeners.forEach(fn => fn({ key: 'tri-city-theme', newValue: null })); assert.equal(second.service.dark(), false);
  env.media.matches = true; env.mediaListeners.forEach(fn => fn()); assert.equal(second.service.dark(), true); second.destroy();
});

test('early theme script agrees with the app before bootstrap, including storage failures', () => {
  const code = readFileSync(new URL('../public/theme-init.js', import.meta.url), 'utf8');
  for (const [saved, system, blocked, expected] of [
    ['light', true, false, 'light'], ['dark', false, false, 'dark'], [null, true, false, 'dark'],
    ['invalid', false, false, 'light'], [null, true, true, 'dark']
  ] as const) {
    const env = environment(saved, system, blocked); runInNewContext(code, env);
    assert.equal(env.document.documentElement.dataset['theme'], expected);
    const app = start(env); assert.equal(app.service.dark(), expected === 'dark'); app.destroy();
  }
});
