import { openDirectory, readEvents, request } from './api';
import { MAX_QUERY, type Bootstrap, type HistoryPage, type Migration, type Model, type PromptMode, type Settings, type SettingsUpdate, type Translation } from './contracts';
import { clip } from './format';
/** How long a deleted record can be brought back. After that nothing of it remains, on disk or in memory. */
export const UNDO_MS = 6000;
/** A pause in typing before the history search runs, so each keystroke does not scan every record. */
export const SEARCH_DEBOUNCE_MS = 180;
/** The record just deleted, kept while its notice offers Undo, with what the page showed of it then. */
export interface Undo { notice: string; record: Translation; selected?: Translation; current?: Translation; draft?: string }
export interface ViewState {
  loaded: boolean; busy: boolean; draft: string; current: Translation | null; selected: Translation | null;
  settings: Settings | null; defaultPrompt: string; models: Model[]; modelWarnings: string[]; refreshingModels: boolean;
  history: HistoryPage; loadingMore: boolean; error: string; notice: string; undo: Undo | null; connected: boolean;
  /** Text in the search field, exactly as typed (including an in-progress IME composition). */
  search: string;
  /** Committed keyword whose results are shown or loading; empty while browsing the full history. */
  query: string;
  searching: boolean; results: HistoryPage | null; searchError: string;
}
export class Controller {
  private state: ViewState = { loaded: false, busy: false, draft: '', current: null, selected: null, settings: null, defaultPrompt: '', models: [], modelWarnings: [], refreshingModels: false, history: { items: [], total: 0, next: null, warnings: [] }, loadingMore: false, error: '', notice: '', undo: null, connected: false, search: '', query: '', searching: false, results: null, searchError: '' };
  private listeners = new Set<() => void>();
  private stream?: AbortController;
  private attached = false;
  private generation = 0;
  // Reads never take the busy lock; sequence numbers make the latest request win instead.
  private historySeq = 0;
  private viewSeq = 0;
  private searchTimer?: ReturnType<typeof setTimeout>;
  private searchSeq = 0;
  // The Undo window is timed here, not by the notice on screen: leaving the page must not keep a deleted record alive.
  private undoTimer?: ReturnType<typeof setTimeout>;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.state;
  private patch(patch: Partial<ViewState>) { this.state = { ...this.state, ...patch }; for (const listener of this.listeners) listener(); }
  get running() { return this.state.current?.status === 'running'; }
  setDraft(draft: string) { this.patch({ draft }); }
  dismissError = () => { if (this.state.error) this.patch({ error: '' }); };
  dismissNotice = () => { clearTimeout(this.undoTimer); if (this.state.notice || this.state.undo) this.patch({ notice: '', undo: null }); };
  /** A plain confirmation. It ends any Undo offer, and with it the kept copy of the deleted record. */
  notify(notice: string) { this.forget(); this.patch({ notice }); }
  /** Closes the Undo window: drops the deleted record, and its notice if that is still showing. */
  private forget() {
    clearTimeout(this.undoTimer);
    const { undo, notice } = this.state;
    if (undo) this.patch({ undo: null, ...(notice === undo.notice ? { notice: '' } : {}) });
  }
  report = (error: unknown) => { this.patch({ error: error instanceof Error ? error.message : String(error) }); };
  /** Serializes mutations. Dialogs pass quiet so the error is shown in place rather than in the page banner. */
  async perform<T>(fn: () => Promise<T>, quiet = false): Promise<T | undefined> {
    if (this.state.busy) return;
    this.patch({ busy: true, error: '' });
    try { return await fn(); } catch (error) { if (!quiet) this.report(error); throw error; } finally { this.patch({ busy: false }); }
  }
  attach() { this.attached = true; void this.reload().catch(this.report); return () => { this.attached = false; this.generation++; this.stream?.abort(); clearTimeout(this.searchTimer); this.patch({ connected: false }); }; }
  async reload() {
    const generation = ++this.generation;
    const data = await request<Bootstrap>({ action: 'bootstrap' });
    if (!this.attached || generation !== this.generation) return;
    this.patch({ settings: data.settings, defaultPrompt: data.defaultPrompt, current: data.active, loaded: true, ...(!this.state.loaded && data.active ? { draft: data.active.source } : {}) });
    if (data.active?.status === 'running') this.connect(data.active.id);
    await Promise.all([this.refreshModels(), this.history(), this.refreshSearch()]);
  }
  async refreshModels() {
    this.patch({ refreshingModels: true });
    try {
      const result = await request<{ models: Model[]; warnings: string[] }>({ action: 'models' });
      this.patch({ models: result.models, modelWarnings: result.warnings });
    } finally { this.patch({ refreshingModels: false }); }
  }
  async history() {
    const seq = ++this.historySeq, history = await request<HistoryPage>({ action: 'history', offset: 0 });
    if (seq === this.historySeq) this.patch({ history });
  }
  async loadMore() {
    const { next } = this.state.history, seq = this.historySeq;
    if (next === null || this.state.loadingMore) return;
    this.patch({ loadingMore: true });
    try {
      const page = await request<HistoryPage>({ action: 'history', offset: next });
      if (seq === this.historySeq) this.patch({ history: { ...page, items: [...this.state.history.items, ...page.items] } });
    } catch (error) { this.report(error); } finally { this.patch({ loadingMore: false }); }
  }
  /**
   * Live search input: the field updates at once and the request waits for a pause in typing. While an IME is
   * composing, only the text follows the input; the search runs once the committed characters arrive.
   */
  setSearch(text: string, composing = false) {
    const value = text.replace(/[\r\n]+/g, ' ').slice(0, MAX_QUERY);
    if (value !== this.state.search) this.patch({ search: value });
    if (composing) return;
    const query = value.replace(/\s+/g, ' ').trim();
    if (query === this.state.query) return;
    clearTimeout(this.searchTimer);
    const seq = ++this.searchSeq;
    if (!query) { this.patch({ query: '', results: null, searching: false, searchError: '' }); return; }
    this.patch({ query, results: null, searching: true, searchError: '' });
    this.searchTimer = setTimeout(() => { void this.fetchSearch(query, 0, seq); }, SEARCH_DEBOUNCE_MS);
  }
  clearSearch() { this.setSearch(''); }
  private async fetchSearch(query: string, offset: number, seq: number) {
    try {
      const page = await request<HistoryPage>({ action: 'search', query, offset });
      if (seq !== this.searchSeq) return;
      this.patch({ results: page, searching: false, searchError: '' });
    } catch (error) {
      if (seq !== this.searchSeq) return;
      this.patch({ searching: false, searchError: error instanceof Error ? error.message : String(error) });
    }
  }
  retrySearch() {
    const query = this.state.query;
    if (!query || this.state.searching) return;
    const seq = ++this.searchSeq;
    this.patch({ results: null, searching: true, searchError: '' });
    void this.fetchSearch(query, 0, seq);
  }
  async searchMore() {
    const { results, loadingMore, query } = this.state;
    if (!results || results.next === null || !query || loadingMore) return;
    const seq = this.searchSeq;
    this.patch({ loadingMore: true });
    try {
      const page = await request<HistoryPage>({ action: 'search', query, offset: results.next });
      if (seq === this.searchSeq && this.state.results) this.patch({ results: { ...page, items: [...this.state.results.items, ...page.items] } });
    } catch (error) { this.report(error); } finally { this.patch({ loadingMore: false }); }
  }
  /** Re-runs the current search after the history changed; browsing (empty keyword) does nothing. */
  private async refreshSearch() {
    const query = this.state.query;
    if (!query) return;
    clearTimeout(this.searchTimer);
    const seq = ++this.searchSeq;
    try {
      const page = await request<HistoryPage>({ action: 'search', query, offset: 0 });
      if (seq === this.searchSeq) this.patch({ results: page, searching: false, searchError: '' });
    } catch (error) {
      if (seq === this.searchSeq) this.patch({ searching: false, searchError: error instanceof Error ? error.message : String(error) });
    }
  }
  async saveSettings(settings: SettingsUpdate) {
    const saved = await request<Settings>({ action: 'settings', settings }); this.patch({ settings: saved }); return saved;
  }
  async start() {
    const current = await request<Translation>({ action: 'start', source: this.state.draft });
    this.viewSeq++; this.patch({ current, selected: null, notice: '' }); this.connect(current.id); await this.refreshLists();
  }
  private connect(id: string) {
    this.stream?.abort(); if (!this.attached) return;
    const abort = this.stream = new AbortController(); this.patch({ connected: true });
    void readEvents(id, abort.signal, event => {
      if (abort.signal.aborted) return;
      if (event.type === 'snapshot' || event.type === 'done') this.patch({ current: event.record });
      else if (this.state.current?.id === id) this.patch({ current: { ...this.state.current, result: event.result ?? this.state.current.result + (event.delta ?? ''), phase: event.phase, updatedAt: event.updatedAt } });
    }).then(async () => {
      if (abort.signal.aborted) return;
      if (this.state.current?.status === 'running') throw new Error('实时连接已断开，后台翻译可能仍在进行。');
      await this.refreshLists();
    }).catch(error => { if (!abort.signal.aborted) this.report(error); }).finally(() => { if (this.stream === abort) this.patch({ connected: false }); });
  }
  async stop() { if (!this.state.current) return; const current = await request<Translation>({ action: 'stop', id: this.state.current.id }); this.patch({ current }); await this.refreshLists(); }
  async retrySave() { const current = await request<Translation>({ action: 'retry-save' }); this.patch({ current, notice: '历史记录已保存' }); await this.refreshLists(); }
  /** Reloads the full history and, when a keyword is active, its search results too. */
  private refreshLists() { return Promise.all([this.history(), this.refreshSearch()]); }
  /** Reads a record without changing what the page shows (copy or reuse from the history list). */
  read(id: string) { return id === this.state.current?.id ? Promise.resolve(this.state.current) : request<Translation>({ action: 'read', id }); }
  async open(id: string) {
    const seq = ++this.viewSeq;
    if (id === this.state.current?.id) { this.patch({ selected: null }); return; }
    const selected = await request<Translation>({ action: 'read', id });
    if (seq === this.viewSeq) this.patch({ selected });
  }
  showCurrent() { this.viewSeq++; if (this.state.selected) this.patch({ selected: null }); }
  newTranslation(source = '') { this.viewSeq++; this.patch({ draft: source, selected: null, ...(!this.running ? { current: null } : {}) }); }
  /** Puts a record's source back into the workspace, ready to translate again, and says so. */
  refill(source: string) { this.newTranslation(source); this.notify('已填入原文，按 Ctrl + Enter 开始翻译'); }
  /** Deletes at once. The host hands the record back, and it stays here while the notice offers to undo. */
  async remove(id: string) {
    const { selected, current, draft } = this.state;
    const record = await request<Translation>({ action: 'delete', id }), notice = `已删除「${clip(record.source)}」`;
    const shown = selected?.id === id, working = current?.id === id;
    this.patch({
      ...(shown ? { selected: null } : {}), ...(working ? { current: null, draft: '' } : {}),
      notice, undo: { notice, record, ...(shown ? { selected } : {}), ...(working ? { current, draft } : {}) },
    });
    clearTimeout(this.undoTimer); this.undoTimer = setTimeout(() => this.forget(), UNDO_MS);
    await this.refreshLists();
  }
  /** Writes the record back and shows it again where it was, unless something else has taken its place meanwhile. */
  async undoRemove() {
    const { undo, notice, selected, current } = this.state;
    if (!undo || undo.notice !== notice) return;
    await request({ action: 'restore', record: undo.record });
    clearTimeout(this.undoTimer);
    if (undo.selected && !selected) this.viewSeq++;
    this.patch({
      ...(undo.selected && !selected ? { selected: undo.selected } : {}),
      ...(undo.current && !current ? { current: undo.current, draft: undo.draft } : {}),
      undo: null, notice: '已恢复这条记录',
    });
    await this.refreshLists();
  }
  async clear() {
    await request({ action: 'clear', confirm: true });
    clearTimeout(this.undoTimer); clearTimeout(this.searchTimer); this.searchSeq++;
    this.patch({ selected: null, current: null, draft: '', notice: '历史记录已清空', undo: null, search: '', query: '', results: null, searching: false, searchError: '' });
    await this.history();
  }
  async migrate(directory: string) {
    const result = await request<Migration>({ action: 'migrate', directory });
    this.patch({ settings: { ...this.state.settings!, directory: result.directory }, notice: `已迁移 ${result.moved} 条记录。${result.oldDirectoryRemoved ? '旧目录已删除。' : ''}${result.warnings.join(' ')}` }); await this.refreshLists(); return result;
  }
  async openDirectory() { await openDirectory('history'); }
  async switchPrompt(mode: PromptMode) {
    const settings = await request<Settings>({ action: 'prompt-mode', mode }); this.patch({ settings }); return settings;
  }
  async refreshPrompt() {
    const settings = await request<Settings>({ action: 'refresh-prompt' }); this.patch({ settings }); return settings;
  }
  async openPrompts() { await openDirectory('prompts'); }
}
