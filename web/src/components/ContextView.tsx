import { useEffect, useMemo, useState, type FormEvent } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ApiError,
  archiveProjectContext,
  createProjectContext,
  getProjectContext,
  listProjectContext,
  listProjectContextRevisions,
  restoreProjectContext,
  updateProjectContext,
} from "../api";
import { LinearIcon } from "./LinearIcon";
import {
  CONTEXT_KINDS,
  CONTEXT_SOURCE_TYPES,
  type ContextCreateInput,
  type ContextEntry,
  type ContextKind,
  type ContextRevision,
  type ContextSourceType,
} from "../types";

const KIND_LABELS: Record<ContextKind, string> = {
  requirement: "需求",
  decision: "决策",
  constraint: "约束",
  fact: "事实",
  risk: "风险",
  handoff: "交接",
  summary: "摘要",
};

const SOURCE_LABELS: Record<ContextSourceType, string> = {
  manual: "手动",
  issue: "议题",
  comment: "评论",
  thread_summary: "线程摘要",
  agent: "Agent",
};

interface ContextViewProps {
  projectId: string;
  revision?: number;
  onChanged?: () => void;
  onError?: (message: string | null) => void;
}

interface Draft {
  kind: ContextKind;
  title: string;
  body: string;
  tags: string;
  sourceType: ContextSourceType;
  sourceId: string;
  sourceThreadId: string;
  pinned: boolean;
}

function emptyDraft(): Draft {
  return {
    kind: "requirement",
    title: "",
    body: "",
    tags: "",
    sourceType: "manual",
    sourceId: "",
    sourceThreadId: "",
    pinned: false,
  };
}

function draftFromEntry(entry: ContextEntry): Draft {
  return {
    kind: entry.kind,
    title: entry.title,
    body: entry.body,
    tags: entry.tags.join(", "),
    sourceType: entry.sourceType,
    sourceId: entry.sourceId ?? "",
    sourceThreadId: entry.sourceThreadId ?? "",
    pinned: entry.pinned,
  };
}

function displayTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) {
    return "内容已被其他协作者更新。当前草稿已保留，请刷新条目后重试。";
  }
  if (error instanceof ApiError && error.status === 0) return error.message;
  return error instanceof Error ? error.message : "共享上下文操作失败，请稍后重试。";
}

function MarkdownBody({ value }: { value: string }) {
  return (
    <div className="context-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={defaultUrlTransform}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
        }}
      >
        {value}
      </ReactMarkdown>
    </div>
  );
}

export function ContextView({ projectId, revision = 0, onChanged, onError }: ContextViewProps) {
  const [entries, setEntries] = useState<ContextEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<ContextKind | "">("");
  const [tag, setTag] = useState("");
  const [pinned, setPinned] = useState<"all" | "true" | "false">("all");
  const [archived, setArchived] = useState<"false" | "true" | "all">("false");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [versionConflict, setVersionConflict] = useState(false);
  const [history, setHistory] = useState<ContextRevision[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  const selected = useMemo(
    () => entries.find((entry) => entry.id === selectedId) ?? entries[0] ?? null,
    [entries, selectedId],
  );

  const syncError = (message: string | null) => {
    setError(message);
    onError?.(message);
  };

  async function loadEntries(options: { append?: boolean; cursor?: string | null } = {}) {
    const append = options.append === true;
    if (append) setLoadingMore(true);
    else setLoading(true);
    try {
      const response = await listProjectContext(projectId, {
        query,
        kind: kind || null,
        tag: tag || null,
        pinned: pinned === "all" ? null : pinned === "true",
        archived,
        limit: 50,
        cursor: options.cursor ?? null,
      });
      setEntries((current) => append ? [...current, ...response.entries] : response.entries);
      setNextCursor(response.nextCursor);
      setSelectedId((current) => {
        if (append && current) return current;
        if (current && response.entries.some((entry) => entry.id === current)) return current;
        return response.entries[0]?.id ?? null;
      });
      syncError(null);
    } catch (loadFailure) {
      if ((loadFailure as Error).name !== "AbortError") syncError(errorMessage(loadFailure));
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      if (!cancelled) void loadEntries();
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // Revision is deliberately included so another client invalidates this view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, query, kind, tag, pinned, archived, revision]);

  function openCreate() {
    setEditingId(null);
    setDraft(emptyDraft());
    setActionError(null);
    setVersionConflict(false);
    setEditorOpen(true);
  }

  function openEdit(entry: ContextEntry) {
    setEditingId(entry.id);
    setDraft(draftFromEntry(entry));
    setActionError(null);
    setVersionConflict(false);
    setEditorOpen(true);
  }

  function closeEditor() {
    if (!saving) setEditorOpen(false);
  }

  function draftInput(): ContextCreateInput {
    return {
      kind: draft.kind,
      title: draft.title,
      body: draft.body,
      tags: draft.tags.split(",").map((item) => item.trim()).filter(Boolean),
      sourceType: draft.sourceType,
      sourceId: draft.sourceId.trim() || null,
      sourceThreadId: draft.sourceThreadId.trim() || null,
      pinned: draft.pinned,
    };
  }

  async function saveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.title.trim() || !draft.body.trim() || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      let saved: ContextEntry;
      if (editingId) {
        const current = entries.find((entry) => entry.id === editingId);
        if (!current) throw new Error("条目已从当前列表移除，请刷新后重试。");
        saved = await updateProjectContext(current, draftInput());
      } else {
        saved = await createProjectContext(projectId, draftInput());
      }
      setEntries((current) => editingId
        ? current.map((entry) => entry.id === saved.id ? saved : entry)
        : [saved, ...current]);
      setSelectedId(saved.id);
      setEditorOpen(false);
      setVersionConflict(false);
      onChanged?.();
      syncError(null);
    } catch (saveFailure) {
      const message = errorMessage(saveFailure);
      setActionError(message);
      setVersionConflict(saveFailure instanceof ApiError && saveFailure.status === 409);
      onError?.(message);
      // Keep editor and draft open on conflicts so no user text is lost.
    } finally {
      setSaving(false);
    }
  }

  async function refreshConflictBase() {
    if (!editingId) return;
    setSaving(true);
    try {
      const latest = await getProjectContext(editingId);
      setEntries((current) => current.map((entry) => entry.id === latest.id ? latest : entry));
      setActionError("已刷新到最新版本，当前草稿未改变。现在可以重新保存。");
      setVersionConflict(false);
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  }

  async function toggleArchive(entry: ContextEntry) {
    try {
      const changed = entry.archivedAt
        ? await restoreProjectContext(entry)
        : await archiveProjectContext(entry);
      setEntries((current) => {
        if (archived === "false" && changed.archivedAt) return current.filter((item) => item.id !== changed.id);
        if (archived === "true" && !changed.archivedAt) return current.filter((item) => item.id !== changed.id);
        return current.map((item) => item.id === changed.id ? changed : item);
      });
      setSelectedId(changed.id);
      onChanged?.();
    } catch (failure) {
      const message = errorMessage(failure);
      syncError(message);
    }
  }

  async function loadHistory(entry: ContextEntry) {
    setHistoryLoading(true);
    try {
      setHistory(await listProjectContextRevisions(entry.id));
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setHistoryLoading(false);
    }
  }

  return (
    <section className="context-view" aria-label="项目共享上下文">
      <header className="context-heading">
        <div>
          <p className="context-eyebrow"><LinearIcon name="file" /> QM Lite</p>
          <h1>项目共享上下文</h1>
        </div>
        <button type="button" className="button primary context-create-button" onClick={openCreate}>
          <LinearIcon name="createIssue" /> 新建上下文
        </button>
      </header>

      <div className="context-filters" role="search">
        <label className="context-search-field">
          <LinearIcon name="search" />
          <span className="sr-only">搜索共享上下文</span>
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索标题、正文或标签" />
        </label>
        <label className="context-filter-control"><span>类型</span><select value={kind} onChange={(event) => setKind(event.target.value as ContextKind | "")}><option value="">全部类型</option>{CONTEXT_KINDS.map((value) => <option value={value} key={value}>{KIND_LABELS[value]}</option>)}</select></label>
        <label className="context-filter-control"><span>标签</span><input value={tag} onChange={(event) => setTag(event.target.value)} placeholder="例如 api" /></label>
        <label className="context-filter-control"><span>状态</span><select value={archived} onChange={(event) => setArchived(event.target.value as typeof archived)}><option value="false">有效</option><option value="true">已归档</option><option value="all">全部</option></select></label>
        <label className="context-filter-toggle"><input type="checkbox" checked={pinned === "true"} onChange={(event) => setPinned(event.target.checked ? "true" : "all")} /><span><LinearIcon name="favorite" />仅看置顶</span></label>
      </div>

      {error && <div className="context-alert" role="alert"><LinearIcon name="alert" /><span>{error}</span><button type="button" onClick={() => void loadEntries()}>重试</button></div>}

      <div className="context-layout">
        <div className="context-list" aria-live="polite">
          {loading ? <div className="context-state"><span className="loading-spinner" />正在加载共享上下文…</div> : entries.length === 0 ? (
            <div className="context-state context-empty"><LinearIcon name="file" /><strong>还没有匹配的上下文</strong><button type="button" className="button" onClick={openCreate}>创建第一条</button></div>
          ) : <>
            {entries.map((entry) => <button type="button" className={`context-list-item${selected?.id === entry.id ? " is-selected" : ""}`} key={entry.id} onClick={() => { setSelectedId(entry.id); setHistory(null); }}>
              <span className={`context-kind context-kind-${entry.kind}`}>{KIND_LABELS[entry.kind]}</span>
              {entry.pinned && <LinearIcon name="favorite" className="context-pin-icon" title="已置顶" />}
              <strong>{entry.title}</strong>
              <span className="context-list-preview">{entry.body.replace(/[#*_`\n]/g, " ").slice(0, 120)}</span>
              <span className="context-list-meta">{entry.authorName} · v{entry.version} · {displayTime(entry.updatedAt)}</span>
            </button>)}
            {nextCursor && <button type="button" className="context-load-more" disabled={loadingMore} onClick={() => void loadEntries({ append: true, cursor: nextCursor })}>{loadingMore ? "正在加载…" : "加载更多"}</button>}
          </>}
        </div>

        <article className="context-detail">
          {!selected ? <div className="context-detail-placeholder"><LinearIcon name="file" /><span>选择一条上下文查看详情</span></div> : <>
            <header className="context-detail-header">
              <div><span className={`context-kind context-kind-${selected.kind}`}>{KIND_LABELS[selected.kind]}</span>{selected.pinned && <span className="context-pinned-label"><LinearIcon name="favorite" />置顶</span>}<h2>{selected.title}</h2></div>
              <div className="context-detail-actions"><button type="button" className="icon-button" aria-label="编辑上下文" title="编辑上下文" onClick={() => openEdit(selected)}><LinearIcon name="write" /></button><button type="button" className="icon-button" aria-label={selected.archivedAt ? "恢复上下文" : "归档上下文"} title={selected.archivedAt ? "恢复上下文" : "归档上下文"} onClick={() => void toggleArchive(selected)}><LinearIcon name={selected.archivedAt ? "recurrence" : "trash"} /></button></div>
            </header>
            <div className="context-detail-meta"><span>来源：{SOURCE_LABELS[selected.sourceType]}</span>{selected.sourceId && <span>关联：{selected.sourceId}</span>}{selected.sourceThreadId && <span>线程：{selected.sourceThreadId}</span>}<span>作者：{selected.authorName}</span><span>更新于 {displayTime(selected.updatedAt)} · v{selected.version}</span></div>
            {selected.tags.length > 0 && <div className="context-tags">{selected.tags.map((item) => <span key={item}>#{item}</span>)}</div>}
            <MarkdownBody value={selected.body} />
            <footer className="context-detail-footer"><span>创建于 {displayTime(selected.createdAt)}</span><button type="button" className="context-history-button" onClick={() => { if (history) setHistory(null); else void loadHistory(selected); }}>{history ? "隐藏历史" : "查看版本历史"}</button></footer>
            {historyLoading && <div className="context-history-state">正在加载历史…</div>}
            {history && <div className="context-history" aria-label="上下文版本历史">{history.map((item) => <div className="context-history-item" key={item.id}><div><strong>v{item.version} · {item.title}</strong><span>{item.authorName} · {displayTime(item.createdAt)}</span></div><details><summary>查看版本内容</summary><MarkdownBody value={item.body} /></details></div>)}</div>}
          </>}
        </article>
      </div>

      {editorOpen && <div className="context-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeEditor(); }}><form className="context-editor" role="dialog" aria-modal="true" aria-labelledby="context-editor-title" onSubmit={(event) => void saveDraft(event)}>
        <header><div><span className="context-eyebrow"><LinearIcon name="write" /> {editingId ? "编辑上下文" : "新建上下文"}</span><h2 id="context-editor-title">{editingId ? "更新项目共享上下文" : "记录一条可复用上下文"}</h2></div><button type="button" className="icon-button" aria-label="关闭" onClick={closeEditor} disabled={saving}><LinearIcon name="close" /></button></header>
        <div className="context-editor-grid"><label><span>类型</span><select value={draft.kind} onChange={(event) => setDraft((current) => ({ ...current, kind: event.target.value as ContextKind }))}>{CONTEXT_KINDS.map((value) => <option value={value} key={value}>{KIND_LABELS[value]}</option>)}</select></label><label className="context-editor-wide"><span>标题</span><input autoFocus required maxLength={200} value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} placeholder="例如：D1 迁移必须保留本地 SQLite 语义" /></label><label className="context-editor-wide"><span>正文（支持 Markdown）</span><textarea required maxLength={65536} rows={10} value={draft.body} onChange={(event) => setDraft((current) => ({ ...current, body: event.target.value }))} placeholder="记录背景、证据、约束或下一步交接信息…" /></label><label><span>标签</span><input value={draft.tags} onChange={(event) => setDraft((current) => ({ ...current, tags: event.target.value }))} placeholder="以逗号分隔" /></label><label><span>来源类型</span><select value={draft.sourceType} onChange={(event) => setDraft((current) => ({ ...current, sourceType: event.target.value as ContextSourceType }))}>{CONTEXT_SOURCE_TYPES.map((value) => <option value={value} key={value}>{SOURCE_LABELS[value]}</option>)}</select></label><label><span>来源 ID（可选）</span><input value={draft.sourceId} onChange={(event) => setDraft((current) => ({ ...current, sourceId: event.target.value }))} /></label><label><span>来源线程（可选）</span><input value={draft.sourceThreadId} onChange={(event) => setDraft((current) => ({ ...current, sourceThreadId: event.target.value }))} /></label><label className="context-editor-pin"><input type="checkbox" checked={draft.pinned} onChange={(event) => setDraft((current) => ({ ...current, pinned: event.target.checked }))} /><span><LinearIcon name="favorite" />置顶</span></label></div>
        {actionError && <div className="context-alert" role="alert"><LinearIcon name="alert" /><span>{actionError}</span>{versionConflict && <button type="button" disabled={saving} onClick={() => void refreshConflictBase()}>刷新最新版本</button>}</div>}
        <footer className="context-editor-footer"><div><button type="button" className="button" onClick={closeEditor} disabled={saving}>取消</button><button type="submit" className="button primary" disabled={saving || !draft.title.trim() || !draft.body.trim()}>{saving ? "正在保存…" : "保存上下文"}</button></div></footer>
      </form></div>}
    </section>
  );
}
