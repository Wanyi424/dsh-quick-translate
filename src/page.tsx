import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, CircleAlert, Copy, Gauge, History, LoaderCircle, MoreHorizontal, PanelLeftClose, PenLine, Search, SearchX, Settings2, Trash2, X } from 'lucide-react';
import type { Controller } from './controller';
import { MAX_QUERY, type HistoryPage, type Status, type Summary, type Translation } from './contracts';
import { STATUS, clip, count, fullTime, groupOf, startOfDay, timeOf } from './format';
import { LayerContext, Menu, Toast, anchorAt, anchorFrom, copyText, usePresence, type MenuAnchor, type MenuEntry } from './ui';
import { ResultPane, SourcePane } from './workspace';
import { ConfirmDialog, MigrateDialog, SettingsSheet } from './settings';
import { DetailsDialog } from './details';
import css from './styles.css';

type Layout = 'wide' | 'medium' | 'narrow';
type Modal = { kind: 'migrate' } | { kind: 'clear' } | { kind: 'details'; record: Translation } | null;
const RAIL_KEY = 'dsh-translate:history-rail';
function readRail() {
  try {
    const val = localStorage.getItem(RAIL_KEY) ?? localStorage.getItem('dsh-quick-translate:history-rail');
    return val !== 'hidden';
  } catch { return true; }
}
function saveRail(shown: boolean) { try { localStorage.setItem(RAIL_KEY, shown ? 'shown' : 'hidden'); } catch { /* Preference only. */ } }

/**
 * Plugin width, not window width: the host sidebar and window size both change the space available. Unknown (null) until
 * the first measurement, which happens before the first paint; nothing layout-dependent, such as the rail, renders from a guess.
 */
function useLayout(element: HTMLElement | null): Layout | null {
  const [layout, setLayout] = useState<Layout | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = (width: number) => setLayout(width >= 1040 ? 'wide' : width >= 720 ? 'medium' : 'narrow');
    measure(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(element); return () => observer.disconnect();
  }, [element]);
  return layout;
}

/** Marks every case-insensitive occurrence of the keyword in a result row. */
function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.toLowerCase();
  if (!needle) return <>{text}</>;
  const hay = text.toLowerCase(), parts: React.ReactNode[] = [];
  let from = 0, at = hay.indexOf(needle);
  while (at >= 0) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at} className="dqt-mark">{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length; at = hay.indexOf(needle, from);
  }
  if (!parts.length) return <>{text}</>;
  if (from < text.length) parts.push(text.slice(from));
  return <>{parts}</>;
}

const HistoryRail = memo(function HistoryRail({ c, history, loaded, loadingMore, viewingId, currentId, currentStatus, running, busy, search, query, searching, results, searchError, overlay, leaving, onExited, onPick, onCollapse, onDelete, onRefill, onDetails }: {
  c: Controller; history: HistoryPage; loaded: boolean; loadingMore: boolean; viewingId?: string; currentId?: string; currentStatus?: Status;
  running: boolean; busy: boolean; search: string; query: string; searching: boolean; results: HistoryPage | null; searchError: string;
  overlay: boolean; leaving: boolean; onExited(): void; onPick(id: string): void; onCollapse(): void;
  /** Resolves true once the record is deleted. */
  onDelete(id: string): Promise<boolean>; onRefill(source: string): void; onDetails(record: Translation): void;
}) {
  const list = useRef<HTMLDivElement>(null), sentinel = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; item: Summary } | null>(null), shownMenu = usePresence(menu);
  const [focused, setFocused] = useState(false);
  const closeMenu = useCallback(() => setMenu(null), []);
  const today = startOfDay(new Date());
  const active = query.length > 0;
  const page = active ? results : history;
  const groups = useMemo(() => {
    const result: [string, Summary[]][] = [];
    for (const item of history.items) {
      const label = groupOf(item.createdAt, today), last = result.at(-1);
      if (last?.[0] === label) last[1].push(item); else result.push([label, [item]]);
    }
    return result;
  }, [history.items, today]);
  // A new keyword, and the return to the full history, both start at the top of the list.
  useEffect(() => { list.current?.scrollTo({ top: 0 }); }, [query, active]);
  useEffect(() => {
    const target = sentinel.current; if (!target || !page || page.next === null) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      if (active) void c.searchMore(); else void c.loadMore();
    }, { root: list.current, rootMargin: '160px' });
    observer.observe(target); return () => observer.disconnect();
  }, [c, active, query, page?.next, page?.items.length]);
  const live = (item: Summary) => running && item.id === currentId;
  // Deleting hands the focus on to the neighbouring record, so a keyboard user keeps their place in the list;
  // when the last search result goes, focus returns to the search field instead of being dropped.
  const remove = (item: Summary) => {
    const rows = [...list.current!.querySelectorAll<HTMLElement>('.dqt-history-item')], at = rows.findIndex(row => row.dataset.id === item.id);
    const next = rows[at + 1] ?? rows[at - 1];
    void onDelete(item.id).then(done => {
      if (!done) return;
      if (next?.isConnected) next.focus(); else if (active) input.current?.focus();
    });
  };
  const entries = (item: Summary): MenuEntry[] => [
    { label: '复制译文', icon: <Copy />, disabled: !item.preview, onSelect: () => void c.read(item.id).then(record => copyText(record.result)).then(() => c.notify(`已复制「${clip(item.title)}」的译文`)).catch(c.report) },
    { label: '用此原文重译', icon: <PenLine />, disabled: running || busy, onSelect: () => void c.read(item.id).then(record => onRefill(record.source)).catch(c.report) },
    { label: '翻译详情', icon: <Gauge />, onSelect: () => void c.read(item.id).then(onDetails).catch(c.report) },
    'separator',
    { label: live(item) ? '删除（翻译完成后可用）' : '删除', icon: <Trash2 />, danger: true, disabled: busy || live(item), onSelect: () => remove(item) },
  ];
  const row = (item: Summary) => {
    const status = item.id === currentId && currentStatus ? currentStatus : item.status;
    const preview = status === 'completed' ? item.preview : status === 'running' ? '翻译中…' : `${STATUS[status]}${item.preview ? ` · ${item.preview}` : ''}`;
    const title = item.title || '（空白原文）', open = menu?.item.id === item.id;
    return <div key={item.id} className="dqt-history-row" data-menu={open || undefined}>
      <button type="button" className="dqt-history-item" data-id={item.id} data-status={status} aria-current={item.id === viewingId ? 'true' : undefined}
        onClick={() => onPick(item.id)} onContextMenu={event => { event.preventDefault(); setMenu({ anchor: anchorAt(event), item }); }}
        onKeyDown={event => { if (event.key === 'Delete' && !busy && !live(item)) { event.preventDefault(); remove(item); } }}>
        <span className="dqt-history-title">{active ? <Highlight text={title} query={query} /> : title}</span>
        <time dateTime={item.createdAt}>{timeOf(item.createdAt, today)}</time>
        <span className="dqt-history-preview">{status !== 'completed' && <i className="dqt-dot" />}<span>{active ? <Highlight text={preview} query={query} /> : preview}</span></span>
      </button>
      {/* In place of the time on hover or focus: the same menu as a right click. */}
      <button type="button" className="dqt-history-menu-button" aria-label={`${title} 的更多操作`} title="更多操作" aria-haspopup="menu" aria-expanded={open}
        onClick={event => { const trigger = event.currentTarget; setMenu(shown => shown?.anchor.trigger === trigger ? null : { anchor: anchorFrom(trigger), item }); }}><MoreHorizontal /></button>
    </div>;
  };
  const clear = () => { c.clearSearch(); input.current?.focus(); };
  const showSearch = loaded && (history.total > 0 || active);
  const loading = <div className="dqt-search-state" role="status"><LoaderCircle className="dqt-spin" aria-hidden /><p>正在搜索…</p></div>;
  return <aside className="dqt-rail" data-overlay={overlay || undefined} data-leaving={leaving || undefined} inert={leaving} aria-label="翻译历史"
    onAnimationEnd={event => { if (leaving && event.target === event.currentTarget) onExited(); }}>
    <header className="dqt-rail-head"><h2>历史记录</h2>{history.total > 0 && <span className="dqt-count">{count(history.total)}</span>}
      <button type="button" className="dqt-icon-button" aria-label="收起历史记录" title="收起历史记录" onClick={onCollapse}><PanelLeftClose /></button></header>
    {showSearch && <div className="dqt-search" role="search">
      <div className="dqt-search-field" data-focus={focused || undefined}>
        <Search aria-hidden />
        <input ref={input} type="search" aria-label="搜索历史记录" aria-keyshortcuts="/" placeholder="搜索原文或译文" autoComplete="off" spellCheck={false} maxLength={MAX_QUERY} value={search}
          onChange={event => c.setSearch(event.target.value, composing.current)}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={event => { composing.current = false; c.setSearch(event.currentTarget.value, false); }}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onKeyDown={event => {
            if (event.key !== 'Escape' || composing.current) return;
            event.preventDefault(); event.stopPropagation();
            if (search) c.clearSearch(); else event.currentTarget.blur();
          }} />
        {searching && <LoaderCircle className="dqt-spin dqt-search-spin" aria-hidden />}
        {search && <button type="button" className="dqt-search-clear" aria-label="清除搜索" title="清除搜索（Esc）" onClick={clear}><X /></button>}
        {!search && !focused && <kbd aria-hidden>/</kbd>}
      </div>
    </div>}
    <div className="dqt-history" ref={list}>
      {active ? searching ? loading
        : searchError ? <div className="dqt-search-state" data-tone="danger" role="alert"><CircleAlert aria-hidden /><p>搜索失败</p><span>{searchError}</span>
          <button type="button" className="dqt-button dqt-button-secondary" onClick={() => c.retrySearch()}>重试</button></div>
        : results && results.total > 0 ? <>
          <p className="dqt-search-meta" role="status">找到 <b>{count(results.total)}</b> 条记录</p>
          {results.items.map(row)}
          {results.next !== null && <div ref={sentinel} className="dqt-history-more" aria-hidden>{loadingMore && <LoaderCircle className="dqt-spin" />}</div>}
          {results.warnings.length > 0 && <p className="dqt-history-warning">{results.warnings.join(' ')}</p>}
        </>
        : results ? <div className="dqt-search-state"><SearchX aria-hidden /><p role="status">没有找到匹配的记录</p>
          <span>没有包含「{clip(query, 20)}」的原文或译文，换个更短的关键词试试。</span>
          <button type="button" className="dqt-button dqt-button-secondary" onClick={clear}>清除搜索</button></div>
        : loading
      : <>
        {groups.map(([label, items]) => <section key={label} aria-label={label}><h3>{label}</h3>{items.map(row)}</section>)}
        {loaded && !history.total && <div className="dqt-history-empty"><History /><p>还没有翻译记录</p><span>每次翻译都会自动保存在这里，随时回看、复制或重译。</span></div>}
        {history.next !== null && <div ref={sentinel} className="dqt-history-more" aria-hidden>{loadingMore && <LoaderCircle className="dqt-spin" />}</div>}
        {history.warnings.length > 0 && <p className="dqt-history-warning">{history.warnings.join(' ')}</p>}
      </>}
    </div>
    {shownMenu.value && <Menu anchor={shownMenu.value.anchor} label="历史记录操作" entries={entries(shownMenu.value.item)} onClose={closeMenu} leaving={shownMenu.leaving} onExited={shownMenu.settle} />}
  </aside>;
});

/**
 * The history entry carries a label and the record count: an icon alone left most people unaware the history existed.
 * The count pulses when a run lands in the hidden list, tying the result to where it was kept.
 */
function HistoryButton({ total, onClick }: { total: number; onClick(): void }) {
  const badge = useRef<HTMLSpanElement>(null), seen = useRef(total);
  useEffect(() => {
    if (total > seen.current && !matchMedia('(prefers-reduced-motion: reduce)').matches) badge.current?.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.32)' }, { transform: 'scale(1)' }], { duration: 420, easing: 'ease-out' });
    seen.current = total;
  }, [total]);
  return <button type="button" className="dqt-button dqt-history-button" title="展开历史记录" onClick={onClick}>
    <History /><span>历史记录</span>{total > 0 && <span ref={badge} className="dqt-count">{count(total)}</span>}
  </button>;
}

const TopBar = memo(function TopBar({ c, viewing, current, railShown, total, running, busy, loaded, onToggleRail, onSettings, onDelete, onDetails }: {
  c: Controller; viewing: Translation | null; current: Translation | null; railShown: boolean; total: number; running: boolean; busy: boolean; loaded: boolean;
  onToggleRail(): void; onSettings(): void; onDelete(id: string): Promise<boolean>; onDetails(record: Translation): void;
}) {
  const [menu, setMenu] = useState<MenuAnchor | null>(null), shownMenu = usePresence(menu);
  const closeMenu = useCallback(() => setMenu(null), []);
  const record = viewing ?? current;
  const entries: MenuEntry[] = record ? [
    { label: '翻译详情', icon: <Gauge />, onSelect: () => onDetails(record) },
    'separator',
    { label: running && record.id === current?.id ? '删除（翻译完成后可用）' : '删除这条记录', icon: <Trash2 />, danger: true, disabled: busy || (running && record.id === current?.id), onSelect: () => void onDelete(record.id) },
  ] : [];
  return <header className="dqt-bar" data-mode={viewing ? 'history' : undefined}>
    {!railShown && <HistoryButton total={total} onClick={onToggleRail} />}
    {viewing ? <>
      <button type="button" className="dqt-button dqt-back" title="返回当前翻译（Esc）" onClick={() => c.showCurrent()}><ArrowLeft /><span>返回</span></button>
      <div className="dqt-bar-title"><strong>{fullTime(viewing.createdAt)}</strong><span>{viewing.modelName}</span></div>
      {running && <button type="button" className="dqt-live" onClick={() => c.showCurrent()}><i className="dqt-dot" />翻译进行中</button>}
    </> : <div className="dqt-bar-title"><strong>翻译</strong></div>}
    {record && <button type="button" className="dqt-icon-button" aria-label="更多操作" title="更多操作" aria-haspopup="menu" aria-expanded={!!menu}
      onClick={event => setMenu(menu ? null : anchorFrom(event.currentTarget))}><MoreHorizontal /></button>}
    {!viewing && <button type="button" className="dqt-button" disabled={!loaded} onClick={onSettings}><Settings2 /><span>设置</span></button>}
    {shownMenu.value && record && <Menu anchor={shownMenu.value} label="记录操作" entries={entries} onClose={closeMenu} leaving={shownMenu.leaving} onExited={shownMenu.settle} />}
  </header>;
});

export function Page({ controller: c }: { controller: Controller }) {
  const s = useSyncExternalStore(c.subscribe, c.snapshot);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const layout = useLayout(root), wide = layout === 'wide';
  const [railPref, setRailPref] = useState(readRail), [railOverlay, setRailOverlay] = useState(false);
  const [sheet, setSheet] = useState(false), [modal, setModal] = useState<Modal>(null), [promptDraft, setPromptDraft] = useState<string | null>(null);
  useEffect(() => c.attach(), [c]);
  useEffect(() => { if (wide) setRailOverlay(false); }, [wide]);
  const railShown = wide ? railPref : railOverlay, rail = usePresence(railShown);
  // The rail column animates only after the first frame, so measuring the real width at startup does not slide the page.
  const [settled, setSettled] = useState(false);
  useEffect(() => { const frame = requestAnimationFrame(() => setSettled(true)); return () => cancelAnimationFrame(frame); }, []);
  const toggleRail = useCallback(() => {
    if (wide) setRailPref(shown => { saveRail(!shown); return !shown; }); else setRailOverlay(shown => !shown);
  }, [wide]);
  const showHistory = useCallback(() => { if (wide) { saveRail(true); setRailPref(true); } else setRailOverlay(true); }, [wide]);
  // The slash shortcut reaches the search field from anywhere on the page, opening the rail when it is hidden.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      if (!s.loaded || !(s.history.total > 0 || !!s.query)) return;
      if ((event.target as Element | null)?.closest('input, textarea, dialog, [role=menu], [contenteditable]')) return;
      event.preventDefault();
      const focus = () => root?.querySelector<HTMLInputElement>('.dqt-search-field input')?.focus();
      if (railShown) focus(); else { showHistory(); requestAnimationFrame(focus); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [root, s.loaded, s.history.total, s.query, railShown, showHistory]);
  const pick = useCallback((id: string) => { void c.open(id).catch(c.report); setRailOverlay(false); }, [c]);
  // Deleting one record is immediate; its notice offers Undo. Clearing everything still asks first.
  const remove = useCallback((id: string) => c.perform(async () => { await c.remove(id); return true; }).then(Boolean, () => false), [c]);
  const undo = useCallback(() => { void c.perform(() => c.undoRemove()).catch(() => {}); }, [c]);
  // Refilling from the list: the drawer steps aside and the caret waits at the end of the source, so Ctrl+Enter comes next.
  const refill = useCallback((source: string) => {
    c.refill(source); setRailOverlay(false);
    requestAnimationFrame(() => { const area = root?.querySelector<HTMLTextAreaElement>('.dqt-source textarea'); area?.focus(); area?.setSelectionRange(area.value.length, area.value.length); });
  }, [c, root]);
  const showDetails = useCallback((record: Translation) => setModal({ kind: 'details', record }), []);
  const openSettings = useCallback(() => setSheet(true), []);
  const closeModal = () => setModal(null);
  const viewing = s.selected, running = s.current?.status === 'running', busy = s.busy;
  const ready = !!s.settings?.model && s.models.some(m => m.provider === s.settings!.provider && m.id === s.settings!.model);
  const modified = !viewing && !!s.current && s.draft !== s.current.source;
  const canStart = !busy && !running && !viewing && !!s.draft.trim() && ready && !s.current?.saveError;
  const undoable = !!s.undo && s.undo.notice === s.notice;
  // Docked, the rail's column animates its width (transitionend on the root); as a drawer, the rail animates itself.
  return <div ref={setRoot} className="dqt-root" data-layout={layout ?? undefined} data-rail={railShown ? 'shown' : 'hidden'} data-animate={settled || undefined}
    onTransitionEnd={event => { if (event.target === event.currentTarget && event.propertyName === 'grid-template-columns') rail.settle(); }}
    onKeyDown={event => {
      if (event.key === 'Escape' && viewing && !event.defaultPrevented && !(event.target as Element).closest('dialog')) c.showCurrent();
      // Ctrl+Z brings back the record just deleted, except in text fields, where it undoes typing.
      else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z' && undoable && !(event.target as Element).closest('textarea, input, dialog')) { event.preventDefault(); undo(); }
    }}>
    <style>{css}</style>
    <LayerContext.Provider value={root}>
      {rail.value && <div className="dqt-rail-slot"><HistoryRail c={c} history={s.history} loaded={s.loaded} loadingMore={s.loadingMore} viewingId={viewing?.id} currentId={s.current?.id}
        currentStatus={s.current?.status} running={running} busy={busy} search={s.search} query={s.query} searching={s.searching} results={s.results} searchError={s.searchError}
        overlay={!wide} leaving={rail.leaving} onExited={rail.settle}
        onPick={pick} onCollapse={toggleRail} onDelete={remove} onRefill={refill} onDetails={showDetails} /></div>}
      {rail.value && !wide && <button type="button" className="dqt-scrim" data-leaving={rail.leaving || undefined} aria-label="关闭历史记录" onClick={() => setRailOverlay(false)} />}
      <main className="dqt-main">
        <TopBar c={c} viewing={viewing} current={s.current} railShown={railShown} total={s.history.total} running={running} busy={busy} loaded={s.loaded}
          onToggleRail={toggleRail} onSettings={openSettings} onDelete={remove} onDetails={showDetails} />
        {!s.loaded ? <div className="dqt-boot" role="status">{s.error ? <><CircleAlert /><p>{s.error}</p>
          <button type="button" className="dqt-button dqt-button-secondary" onClick={() => void c.reload().catch(c.report)}>重试</button></>
          : <><LoaderCircle className="dqt-spin" /><p>正在打开翻译…</p></>}</div> : <>
          {s.error && <div className="dqt-banner" role="alert"><CircleAlert /><span>{s.error}</span>
            {running && !s.connected && <button type="button" className="dqt-button dqt-button-secondary" disabled={busy} onClick={() => void c.reload().catch(c.report)}>重新连接</button>}
            <button type="button" className="dqt-icon-button" aria-label="关闭错误提示" onClick={c.dismissError}><X /></button></div>}
          <div className="dqt-canvas">
            <div className="dqt-card" data-mode={viewing ? 'history' : undefined}>
              <SourcePane c={c} text={viewing ? viewing.source : s.draft} viewing={viewing} running={running} busy={busy} canStart={canStart}
                startLabel={s.current && !modified ? '重新翻译' : '翻译'} models={s.models} provider={s.settings?.provider ?? ''} model={s.settings?.model ?? ''}
                modelWarnings={s.modelWarnings} refreshingModels={s.refreshingModels} />
              <ResultPane c={c} record={viewing ?? s.current} historic={!!viewing} modified={modified} busy={busy} onDetails={showDetails} onShowHistory={railShown ? undefined : showHistory} />
            </div>
          </div>
        </>}
      </main>
      <Toast message={sheet ? '' : s.notice} action={undoable ? { label: '撤销', onSelect: undo } : undefined} onDismiss={c.dismissNotice} />
      {sheet && s.settings && <SettingsSheet c={c} settings={s.settings} defaultPrompt={s.defaultPrompt} total={s.history.total} running={running} busy={busy}
        draft={promptDraft} onDraft={setPromptDraft} onClose={() => setSheet(false)} onMigrate={() => setModal({ kind: 'migrate' })} onClear={() => setModal({ kind: 'clear' })} />}
      {modal?.kind === 'migrate' && s.settings && <MigrateDialog c={c} current={s.settings.directory} onClose={closeModal} onDone={() => { setModal(null); setSheet(false); }} />}
      {modal?.kind === 'clear' && <ConfirmDialog title="清空全部历史记录？" confirm="确认清空" onClose={closeModal}
        body={`将删除全部 ${s.history.total.toLocaleString()} 条翻译记录。提示词、模型和保存位置设置会保留。此操作无法撤销。`}
        onConfirm={async () => { await c.perform(() => c.clear(), true); setSheet(false); }} />}
      {/* The current run stays live in its dialog: usage arrives with the final event. */}
      {modal?.kind === 'details' && <DetailsDialog record={s.current?.id === modal.record.id ? s.current : modal.record} onClose={closeModal} />}
    </LayerContext.Provider>
  </div>;
}
