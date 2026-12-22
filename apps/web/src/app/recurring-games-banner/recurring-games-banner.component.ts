import { Component, OnDestroy, effect, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../../auth.service';
import { recurringGamesContent, recurringGamesVersion } from './recurring-games-content';

@Component({
  selector: 'app-recurring-games-banner',
  template: `@if (auth.profile()) {
    <section class="recurring-banner" aria-labelledby="recurring-games-heading">
      <h3 id="recurring-games-heading"><button type="button" class="secondary recurring-toggle" [disabled]="loading() || saving() || !version()" [attr.aria-expanded]="expanded() && !loading()" aria-controls="recurring-games-content" (click)="toggle()">{{ content.title }} {{ expanded() ? '(hide)' : '(show)' }}</button></h3>
      @if (loading()) { <p role="status" class="text-sm text-muted mt-3">Loading your saved preference…</p> }
      <div id="recurring-games-content" class="panel recurring-content mt-3" [hidden]="!expanded() || loading()">
        <p class="text-sm text-muted mt-3">{{ content.introduction }}</p>
        <ul class="recurring-games mt-4">@for (game of content.games; track $index) {
          <li><h4 class="font-bold">{{ game.name }}</h4><p class="text-sm font-semibold mt-2">{{ game.schedule }}</p><p class="text-sm mt-1">{{ game.location }}</p><p class="text-sm text-muted mt-2">{{ game.description }}</p></li>
        }</ul>
        <p class="text-sm text-muted mt-4">{{ content.note }}</p>
      </div>
      @if (error()) { <p role="alert" class="notice error mt-3">{{ error() }}</p>@if (!version()) { <button type="button" class="secondary mt-2" (click)="load()" [disabled]="loading()">Try again</button> } }
    </section>
  }`,
  styles: [`:host { display: block; min-width: 0; margin-bottom: 1rem; } .recurring-toggle { display: block; width: 100%; min-height: 44px; text-align: left; overflow-wrap: anywhere; } .recurring-content { padding: 1rem; } .recurring-content > p:first-child { margin-top: 0; } .recurring-games { display: grid; grid-template-columns: minmax(0, 1fr); gap: .65rem; } li { border: 1px solid var(--border); background: var(--surface-muted); border-radius: .65rem; padding: .75rem; overflow-wrap: anywhere; } h4 { font-size: .875rem; }`]
})
export class RecurringGamesBannerComponent implements OnDestroy {
  readonly auth = inject(AuthService);
  private readonly http = inject(HttpClient);
  readonly content = recurringGamesContent;
  readonly expanded = signal(true); readonly loading = signal(false); readonly saving = signal(false); readonly error = signal(''); readonly version = signal('');
  private revision = 0;
  constructor() { effect(() => { const id = this.auth.profile()?.id; void this.load(id); }); }
  async load(id = this.auth.profile()?.id) {
    const revision = ++this.revision;
    this.expanded.set(true); this.error.set(''); this.version.set(''); this.loading.set(!!id); this.saving.set(false);
    if (!id) return;
    try {
      const version = await recurringGamesVersion();
      if (revision !== this.revision || id !== this.auth.profile()?.id) return;
      const preference = await firstValueFrom(this.http.get<{ dismissedVersion: string | null }>('/api/me/recurring-games-banner'));
      if (revision !== this.revision || id !== this.auth.profile()?.id) return;
      this.version.set(version); this.expanded.set(preference.dismissedVersion !== version);
    } catch { if (revision === this.revision && id === this.auth.profile()?.id) this.error.set('Could not load your saved banner preference. Try again.'); }
    finally { if (revision === this.revision) this.loading.set(false); }
  }
  async toggle() {
    const id = this.auth.profile()?.id, version = this.version();
    if (!id || !version || this.loading() || this.saving()) return;
    const revision = this.revision, expanded = this.expanded();
    this.saving.set(true); this.error.set('');
    try {
      await firstValueFrom(this.http.patch('/api/me/recurring-games-banner', { version, collapsed: expanded }));
      if (revision === this.revision && id === this.auth.profile()?.id) this.expanded.set(!expanded);
    } catch { if (revision === this.revision && id === this.auth.profile()?.id) this.error.set('Could not save your banner preference. Please try Hide / Show again.'); }
    finally { if (revision === this.revision) this.saving.set(false); }
  }
  ngOnDestroy() { this.revision++; }
}
