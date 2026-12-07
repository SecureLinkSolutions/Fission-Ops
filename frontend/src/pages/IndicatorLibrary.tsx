import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { apiClient } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { addToast } from '../components/ToastContainer';
import { downloadFile } from '../utils/downloadPdf';
import { ROLE_RANK, ENTITY_TYPE_ICONS, ENTITY_TYPE_COLORS, ENTITY_TYPE_LABELS } from '../utils/constants';

interface Indicator {
  id: string;
  type: string;
  value: string;
  verdict: 'malicious' | 'suspicious' | 'harmless' | 'unreviewed';
  tlp: 'clear' | 'green' | 'amber' | 'red';
  tags: string[];
  notes: string | null;
  origin: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  incident_count: number;
  incidents: { id: string; title: string }[];
}

interface IndicatorList {
  id: string;
  name: string;
  description: string | null;
  tlp: string;
  watched: boolean;
  indicator_count: number;
}

interface ExtractResultItem {
  type: string;
  value: string;
  tags: string[];
  verdict: string;
  tlp: string;
  wasNew: boolean;
}

interface ExtractResponse {
  source: string;
  found: number;
  created: number;
  already_existed: number;
  by_type: Record<string, number>;
  results: ExtractResultItem[];
  email?: { from: string | null; subject: string | null; attachmentCount: number };
}

const VERDICT_DISPLAY: Record<string, { label: string; color: string }> = {
  malicious: { label: 'MALICIOUS', color: '#f85149' },
  suspicious: { label: 'SUSPICIOUS', color: '#d29922' },
  harmless: { label: 'HARMLESS', color: '#3fb950' },
  unreviewed: { label: 'UNREVIEWED', color: '#8b949e' },
};

const TLP_DISPLAY: Record<string, { label: string; color: string }> = {
  clear: { label: 'TLP:CLEAR', color: '#8b949e' },
  green: { label: 'TLP:GREEN', color: '#3fb950' },
  amber: { label: 'TLP:AMBER', color: '#d29922' },
  red: { label: 'TLP:RED', color: '#f85149' },
};

const ENTITY_TYPES = Object.keys(ENTITY_TYPE_LABELS);

function pillBtn(active: boolean): React.CSSProperties {
  return {
    background: 'transparent',
    border: active ? '1px solid #58a6ff' : '1px solid #30363d',
    borderRadius: '20px',
    padding: '4px 12px',
    color: active ? '#58a6ff' : '#6e7681',
    cursor: 'pointer',
    fontSize: '12px',
  };
}

const s: Record<string, React.CSSProperties> = {
  btn: { background: '#238636', border: 'none', borderRadius: '6px', padding: '7px 16px', color: '#fff', fontSize: '13px', fontWeight: 500, cursor: 'pointer' },
  outlineBtn: { background: '#21262d', border: '1px solid #30363d', borderRadius: '6px', padding: '7px 16px', color: '#8b949e', fontSize: '13px', cursor: 'pointer' },
  input: { background: '#0d1117', border: '1px solid #30363d', borderRadius: '6px', padding: '7px 10px', color: '#e6edf3', fontSize: '13px', outline: 'none' },
};

export default function IndicatorLibrary() {
  const { user } = useAuth();
  const canManage = ROLE_RANK[user?.role ?? ''] >= ROLE_RANK['analyst'];
  const canRemove = ROLE_RANK[user?.role ?? ''] >= ROLE_RANK['senior_analyst'];

  const [indicators, setIndicators] = useState<Indicator[]>([]);
  const [lists, setLists] = useState<IndicatorList[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [verdict, setVerdict] = useState('');
  const [quickFilter, setQuickFilter] = useState('');
  const [listFilter, setListFilter] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showAdd, setShowAdd] = useState(false);
  const [addText, setAddText] = useState('');
  const [addTags, setAddTags] = useState('');
  const [addTlp, setAddTlp] = useState('amber');
  const [addListId, setAddListId] = useState('');
  const [showNewList, setShowNewList] = useState(false);
  const [newListName, setNewListName] = useState('');
  const [newListWatched, setNewListWatched] = useState(false);

  const [showExtract, setShowExtract] = useState(false);
  const [extractFile, setExtractFile] = useState<File | null>(null);
  const [extractText, setExtractText] = useState('');
  const [extractSource, setExtractSource] = useState('');
  const [extractListId, setExtractListId] = useState('');
  const [extractDragOver, setExtractDragOver] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extractResult, setExtractResult] = useState<ExtractResponse | null>(null);
  const extractFileInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (type) params.set('type', type);
      if (verdict) params.set('verdict', verdict);
      if (quickFilter === 'expired') params.set('expired', 'true');
      if (listFilter) params.set('list_id', listFilter);
      const [indRes, listRes] = await Promise.all([
        apiClient.get<Indicator[]>(`/indicators?${params}`),
        apiClient.get<IndicatorList[]>('/indicator-lists'),
      ]);
      setIndicators(indRes.data);
      setLists(listRes.data);
    } catch {
      addToast({ id: Date.now().toString(), type: 'error', title: 'Failed to Load', body: 'Could not load the indicator library.', read: false, created_at: new Date().toISOString() });
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, type, verdict, quickFilter, listFilter]);

  useEffect(() => { load(); }, [load]);

  const visible = indicators.filter((i) => {
    if (quickFilter === 'malicious') return i.verdict === 'malicious';
    if (quickFilter === 'suspicious') return i.verdict === 'suspicious';
    if (quickFilter === 'unreviewed') return i.verdict === 'unreviewed';
    return true;
  });

  const counts = {
    all: indicators.length,
    malicious: indicators.filter((i) => i.verdict === 'malicious').length,
    suspicious: indicators.filter((i) => i.verdict === 'suspicious').length,
    unreviewed: indicators.filter((i) => i.verdict === 'unreviewed').length,
    expired: indicators.filter((i) => i.expires_at && new Date(i.expires_at) < new Date()).length,
  };

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function handleAddIndicators() {
    const lines = addText.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return;
    const tags = addTags.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean);
    const items = lines.map((line) => {
      const m = line.match(/^([a-z_]+):(.+)$/i);
      if (m && ENTITY_TYPES.includes(m[1].toLowerCase())) {
        return { type: m[1].toLowerCase(), value: m[2].trim(), tags, tlp: addTlp };
      }
      return { type: guessType(line), value: line, tags, tlp: addTlp };
    });
    try {
      const res = await apiClient.post('/indicators', { indicators: items, list_id: addListId || undefined });
      addToast({ id: Date.now().toString(), type: 'success', title: 'Indicators Added', body: `${res.data.created} new, ${res.data.already_existed} already in the library.`, read: false, created_at: new Date().toISOString() });
      setShowAdd(false);
      setAddText('');
      setAddTags('');
      setAddListId('');
      load();
    } catch {
      addToast({ id: Date.now().toString(), type: 'error', title: 'Add Failed', body: 'Could not add the indicators.', read: false, created_at: new Date().toISOString() });
    }
  }

  function guessType(value: string): string {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return 'ip';
    if (/^[a-f0-9]{32}$|^[a-f0-9]{40}$|^[a-f0-9]{64}$/i.test(value)) return 'file';
    if (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value)) return 'email';
    if (/^https?:\/\//i.test(value)) return 'url';
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)) return 'domain';
    return 'custom';
  }

  async function handleBulkAction(action: string, params: Record<string, unknown> = {}) {
    if (selected.size === 0) return;
    try {
      await apiClient.post('/indicators/bulk', { ids: Array.from(selected), action, ...params });
      addToast({ id: Date.now().toString(), type: 'success', title: 'Updated', body: `Applied to ${selected.size} indicator(s).`, read: false, created_at: new Date().toISOString() });
      setSelected(new Set());
      load();
    } catch {
      addToast({ id: Date.now().toString(), type: 'error', title: 'Action Failed', body: 'Could not complete the bulk action.', read: false, created_at: new Date().toISOString() });
    }
  }

  async function handleExport(format: string) {
    const ids = selected.size > 0 ? Array.from(selected).join(',') : '';
    const params = new URLSearchParams({ format });
    if (ids) params.set('ids', ids);
    await downloadFile(`/indicators/export?${params}`, `indicators.${format === 'stix' || format === 'misp' || format === 'json' ? 'json' : format === 'csv' ? 'csv' : 'txt'}`, 'application/octet-stream');
  }

  async function handleCreateList() {
    if (!newListName.trim()) return;
    try {
      await apiClient.post('/indicator-lists', { name: newListName, watched: newListWatched });
      setNewListName('');
      setNewListWatched(false);
      setShowNewList(false);
      load();
    } catch {
      addToast({ id: Date.now().toString(), type: 'error', title: 'Could Not Create List', body: 'Please try again.', read: false, created_at: new Date().toISOString() });
    }
  }

  function closeExtract() {
    setShowExtract(false);
    setExtractFile(null);
    setExtractText('');
    setExtractSource('');
    setExtractListId('');
    setExtractResult(null);
  }

  function pickExtractFile(file: File) {
    setExtractFile(file);
    setExtractText('');
  }

  function handleExtractFileInput(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) pickExtractFile(file);
    e.target.value = '';
  }

  function handleExtractDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setExtractDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) pickExtractFile(file);
  }

  async function handleExtractSubmit() {
    if (!extractFile && !extractText.trim()) return;
    setExtracting(true);
    try {
      const formData = new FormData();
      if (extractFile) formData.append('file', extractFile);
      else formData.append('text', extractText);
      if (extractSource.trim()) formData.append('source', extractSource.trim());
      if (extractListId) formData.append('list_id', extractListId);

      const ext = extractFile ? extractFile.name.split('.').pop()?.toLowerCase() : undefined;
      const endpoint = ext === 'eml' || ext === 'msg' ? '/indicators/extract-email' : '/indicators/extract';

      const res = await apiClient.post<ExtractResponse>(endpoint, formData, {
        headers: { 'Content-Type': undefined },
      });
      setExtractResult(res.data);
      load();
    } catch (err: unknown) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const msg = (err as any)?.response?.data?.error ?? 'Could not extract indicators from that input.';
      addToast({ id: Date.now().toString(), type: 'error', title: 'Extraction Failed', body: msg, read: false, created_at: new Date().toISOString() });
    } finally {
      setExtracting(false);
    }
  }

  return (
    <div style={{ padding: '32px', maxWidth: '1400px', margin: '0 auto', color: '#e6edf3' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' }}>
        <div>
          <div style={{ fontSize: '22px', fontWeight: 700 }}>Indicator Library</div>
          <div style={{ color: '#8b949e', fontSize: '13px', marginTop: '4px' }}>
            Every indicator seen across every incident, in one place — tag it, watch it, export it.
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          {canManage && <button type="button" style={s.btn} onClick={() => setShowAdd(true)}>+ Add Indicators</button>}
          {canManage && <button type="button" style={s.outlineBtn} onClick={() => setShowExtract(true)}>Extract from Document</button>}
          <div style={{ position: 'relative' as const }}>
            <select style={s.outlineBtn} onChange={(e) => { if (e.target.value) { handleExport(e.target.value); e.target.value = ''; } }} defaultValue="">
              <option value="" disabled>Export…</option>
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
              <option value="stix">STIX 2.1</option>
              <option value="misp">MISP</option>
              <option value="text">Text</option>
            </select>
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '20px', marginTop: '20px' }}>
        {/* Lists sidebar */}
        <div style={{ width: '220px', flexShrink: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <div style={{ color: '#8b949e', fontSize: '11px', fontWeight: 600, textTransform: 'uppercase' as const, letterSpacing: '0.08em' }}>Lists</div>
            {canManage && <button type="button" onClick={() => setShowNewList(true)} style={{ background: 'transparent', border: 'none', color: '#58a6ff', fontSize: '12px', cursor: 'pointer' }}>+ New</button>}
          </div>
          <div
            onClick={() => setListFilter(null)}
            style={{ padding: '6px 10px', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', background: listFilter === null ? '#58a6ff11' : 'transparent', color: listFilter === null ? '#e6edf3' : '#8b949e', marginBottom: '2px' }}
          >
            All indicators
          </div>
          {lists.map((l) => (
            <div
              key={l.id}
              onClick={() => setListFilter(l.id)}
              style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', background: listFilter === l.id ? '#58a6ff11' : 'transparent', color: listFilter === l.id ? '#e6edf3' : '#8b949e', marginBottom: '2px' }}
            >
              <span>{l.watched ? '● ' : ''}{l.name}</span>
              <span style={{ color: '#484f58' }}>{l.indicator_count}</span>
            </div>
          ))}
          {showNewList && (
            <div style={{ marginTop: '10px', padding: '10px', background: '#161b22', border: '1px solid #30363d', borderRadius: '8px' }}>
              <input style={{ ...s.input, width: '100%', boxSizing: 'border-box' as const, marginBottom: '8px' }} placeholder="List name" value={newListName} onChange={(e) => setNewListName(e.target.value)} />
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#8b949e', marginBottom: '8px' }}>
                <input type="checkbox" checked={newListWatched} onChange={(e) => setNewListWatched(e.target.checked)} />
                Watch this list
              </label>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button type="button" style={{ ...s.btn, flex: 1 }} onClick={handleCreateList}>Create</button>
                <button type="button" style={{ ...s.outlineBtn, flex: 1 }} onClick={() => setShowNewList(false)}>Cancel</button>
              </div>
            </div>
          )}
        </div>

        {/* Main content */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' as const }}>
            {([
              ['', `All (${counts.all})`],
              ['malicious', `Malicious (${counts.malicious})`],
              ['suspicious', `Suspicious (${counts.suspicious})`],
              ['unreviewed', `Unreviewed (${counts.unreviewed})`],
              ['expired', `Expired (${counts.expired})`],
            ] as [string, string][]).map(([v, label]) => (
              <button type="button" key={v} style={pillBtn(quickFilter === v)} onClick={() => setQuickFilter(v)}>{label}</button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' as const }}>
            <input style={{ ...s.input, flex: 1, minWidth: '200px' }} placeholder="Search value, tag or note…" value={q} onChange={(e) => setQ(e.target.value)} />
            <select style={s.input} value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">All types</option>
              {ENTITY_TYPES.map((t) => <option key={t} value={t}>{ENTITY_TYPE_LABELS[t]}</option>)}
            </select>
            <select style={s.input} value={verdict} onChange={(e) => setVerdict(e.target.value)}>
              <option value="">Any verdict</option>
              {Object.keys(VERDICT_DISPLAY).map((v) => <option key={v} value={v}>{VERDICT_DISPLAY[v].label}</option>)}
            </select>
          </div>

          {selected.size > 0 && canManage && (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '12px', padding: '10px 14px', background: '#161b22', border: '1px solid #30363d', borderRadius: '8px', flexWrap: 'wrap' as const }}>
              <span style={{ fontSize: '12px', color: '#8b949e' }}>{selected.size} selected</span>
              <select style={s.input} onChange={(e) => { if (e.target.value) { handleBulkAction('set_verdict', { verdict: e.target.value }); e.target.value = ''; } }} defaultValue="">
                <option value="" disabled>Set verdict…</option>
                {Object.keys(VERDICT_DISPLAY).map((v) => <option key={v} value={v}>{VERDICT_DISPLAY[v].label}</option>)}
              </select>
              <select style={s.input} onChange={(e) => { if (e.target.value) { handleBulkAction('set_tlp', { tlp: e.target.value }); e.target.value = ''; } }} defaultValue="">
                <option value="" disabled>Set TLP…</option>
                {Object.keys(TLP_DISPLAY).map((t) => <option key={t} value={t}>{TLP_DISPLAY[t].label}</option>)}
              </select>
              <select style={s.input} onChange={(e) => { if (e.target.value) { handleBulkAction('add_to_list', { list_id: e.target.value }); e.target.value = ''; } }} defaultValue="">
                <option value="" disabled>Add to list…</option>
                {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
              {canRemove && <button type="button" style={{ ...s.outlineBtn, color: '#f85149' }} onClick={() => { if (confirm(`Remove ${selected.size} indicator(s) from the library?`)) handleBulkAction('remove'); }}>Remove</button>}
              <button type="button" style={s.outlineBtn} onClick={() => setSelected(new Set())}>Clear selection</button>
            </div>
          )}

          {loading ? (
            <div style={{ textAlign: 'center' as const, padding: '60px', color: '#8b949e' }}>Loading…</div>
          ) : visible.length === 0 ? (
            <div style={{ textAlign: 'center' as const, padding: '60px', color: '#8b949e' }}>No indicators match the current filters.</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse' as const, fontSize: '13px' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #30363d', color: '#8b949e', textAlign: 'left' as const }}>
                  <th style={{ padding: '8px' }}></th>
                  <th style={{ padding: '8px' }}>Type</th>
                  <th style={{ padding: '8px' }}>Value</th>
                  <th style={{ padding: '8px' }}>Verdict</th>
                  <th style={{ padding: '8px' }}>TLP</th>
                  <th style={{ padding: '8px' }}>Tags</th>
                  <th style={{ padding: '8px' }}>Incidents</th>
                  <th style={{ padding: '8px' }}>Origin</th>
                  <th style={{ padding: '8px' }}>Updated</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((i) => {
                  const verdictDisplay = VERDICT_DISPLAY[i.verdict];
                  const tlpDisplay = TLP_DISPLAY[i.tlp];
                  const expired = i.expires_at && new Date(i.expires_at) < new Date();
                  return (
                    <tr key={i.id} style={{ borderBottom: '1px solid #21262d', opacity: expired ? 0.5 : 1 }}>
                      <td style={{ padding: '8px' }}>
                        <input type="checkbox" checked={selected.has(i.id)} onChange={() => toggleSelect(i.id)} />
                      </td>
                      <td style={{ padding: '8px' }}>
                        <span style={{ background: `${ENTITY_TYPE_COLORS[i.type]}22`, color: ENTITY_TYPE_COLORS[i.type], border: `1px solid ${ENTITY_TYPE_COLORS[i.type]}44`, borderRadius: '4px', padding: '2px 6px', fontSize: '10px', fontWeight: 700 }}>
                          {ENTITY_TYPE_ICONS[i.type] ?? '•'} {ENTITY_TYPE_LABELS[i.type] ?? i.type.toUpperCase()}
                        </span>
                      </td>
                      <td style={{ padding: '8px', fontFamily: 'monospace', color: '#e6edf3' }}>{i.value}</td>
                      <td style={{ padding: '8px' }}>
                        <span style={{ background: `${verdictDisplay.color}22`, color: verdictDisplay.color, border: `1px solid ${verdictDisplay.color}44`, borderRadius: '20px', padding: '2px 10px', fontSize: '11px', fontWeight: 700 }}>{verdictDisplay.label}</span>
                      </td>
                      <td style={{ padding: '8px' }}>
                        <span style={{ color: tlpDisplay.color, fontSize: '11px', fontWeight: 600 }}>{tlpDisplay.label}</span>
                      </td>
                      <td style={{ padding: '8px', color: '#8b949e', fontSize: '12px' }}>{(i.tags ?? []).join(', ')}</td>
                      <td style={{ padding: '8px' }}>
                        {i.incident_count === 0 ? <span style={{ color: '#484f58' }}>—</span> : (
                          <span title={i.incidents.map((inc) => inc.title).join(', ')} style={{ color: '#58a6ff' }}>
                            {i.incidents[0] && <Link to={`/incidents/${i.incidents[0].id}`} style={{ color: '#58a6ff', textDecoration: 'none' }}>{i.incident_count} incident{i.incident_count === 1 ? '' : 's'}</Link>}
                          </span>
                        )}
                      </td>
                      <td style={{ padding: '8px', color: '#8b949e', fontSize: '12px' }}>{i.origin}</td>
                      <td style={{ padding: '8px', color: '#6e7681', fontSize: '12px' }}>{new Date(i.updated_at).toLocaleDateString()}{expired ? ' · expired' : ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {showAdd && (
        <div style={{ position: 'fixed' as const, inset: 0, background: '#000000aa', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }} onClick={() => setShowAdd(false)}>
          <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: '10px', padding: '24px', width: '480px', maxWidth: '90vw' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: '16px', fontWeight: 600, marginBottom: '14px' }}>Add indicators</div>
            <div style={{ color: '#8b949e', fontSize: '12px', marginBottom: '8px' }}>
              One value per line. Prefix with a type to be explicit (e.g. <code>ip:1.2.3.4</code>) or let it auto-detect.
            </div>
            <textarea
              style={{ ...s.input, width: '100%', boxSizing: 'border-box' as const, minHeight: '120px', fontFamily: 'monospace', marginBottom: '10px', resize: 'vertical' as const }}
              value={addText}
              onChange={(e) => setAddText(e.target.value)}
              placeholder={'1.2.3.4\ndomain:evil.example.com\nhash:44d88612fea8a8f36de82e1278abb02f'}
            />
            <input style={{ ...s.input, width: '100%', boxSizing: 'border-box' as const, marginBottom: '10px' }} placeholder="Tags (space or comma separated)" value={addTags} onChange={(e) => setAddTags(e.target.value)} />
            <div style={{ display: 'flex', gap: '8px', marginBottom: '14px' }}>
              <select style={{ ...s.input, flex: 1 }} value={addTlp} onChange={(e) => setAddTlp(e.target.value)}>
                {Object.keys(TLP_DISPLAY).map((t) => <option key={t} value={t}>{TLP_DISPLAY[t].label}</option>)}
              </select>
              <select style={{ ...s.input, flex: 1 }} value={addListId} onChange={(e) => setAddListId(e.target.value)}>
                <option value="">No list</option>
                {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" style={{ ...s.btn, flex: 1 }} onClick={handleAddIndicators}>Save</button>
              <button type="button" style={{ ...s.outlineBtn, flex: 1 }} onClick={() => setShowAdd(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {showExtract && (
        <div style={{ position: 'fixed' as const, inset: 0, background: '#000000aa', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }} onClick={closeExtract}>
          <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: '10px', padding: '24px', width: '560px', maxWidth: '92vw', maxHeight: '85vh', overflowY: 'auto' as const }} onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: '16px', fontWeight: 600, marginBottom: '14px' }}>Extract indicators from document</div>

            {!extractResult ? (
              <>
                <div style={{ color: '#8b949e', fontSize: '12px', marginBottom: '10px' }}>
                  Upload a report (.txt, .csv, .log, .eml, .msg, .pdf, .docx) or paste text below. IPs, domains, URLs, emails and file hashes are pulled out automatically — including defanged notation like <code>hxxp://</code> or <code>evil[.]com</code>. A dropped .eml or Outlook .msg is parsed as a real email (sender, body, attachment hashes) and the resulting indicators are enriched automatically. Anything already in the library is reported as a duplicate, not re-added.
                </div>

                <div
                  onDragOver={(e) => { e.preventDefault(); setExtractDragOver(true); }}
                  onDragLeave={() => setExtractDragOver(false)}
                  onDrop={handleExtractDrop}
                  onClick={() => extractFileInputRef.current?.click()}
                  style={{
                    border: `1px dashed ${extractDragOver ? '#58a6ff' : '#30363d'}`,
                    borderRadius: '8px',
                    padding: '20px',
                    textAlign: 'center' as const,
                    cursor: 'pointer',
                    marginBottom: '10px',
                    background: extractDragOver ? '#58a6ff11' : 'transparent',
                    color: extractFile ? '#e6edf3' : '#8b949e',
                    fontSize: '13px',
                  }}
                >
                  <input
                    ref={extractFileInputRef}
                    type="file"
                    accept=".txt,.csv,.log,.eml,.msg,.pdf,.docx"
                    onChange={handleExtractFileInput}
                    style={{ display: 'none' }}
                  />
                  {extractFile ? (
                    <>
                      📄 {extractFile.name}
                      <button type="button" onClick={(e) => { e.stopPropagation(); setExtractFile(null); }} style={{ marginLeft: '10px', background: 'transparent', border: '1px solid #30363d', borderRadius: '4px', color: '#8b949e', fontSize: '11px', cursor: 'pointer', padding: '2px 8px' }}>Remove</button>
                    </>
                  ) : (
                    'Drag a file here, or click to browse'
                  )}
                </div>

                <div style={{ textAlign: 'center' as const, color: '#484f58', fontSize: '11px', marginBottom: '10px' }}>— or —</div>

                <textarea
                  style={{ ...s.input, width: '100%', boxSizing: 'border-box' as const, minHeight: '100px', fontFamily: 'monospace', marginBottom: '10px', resize: 'vertical' as const, opacity: extractFile ? 0.5 : 1 }}
                  value={extractText}
                  disabled={!!extractFile}
                  onChange={(e) => setExtractText(e.target.value)}
                  placeholder="Paste a threat report, phishing email, or analyst notes here…"
                />

                <input
                  style={{ ...s.input, width: '100%', boxSizing: 'border-box' as const, marginBottom: '10px' }}
                  placeholder={`Source (defaults to ${extractFile ? extractFile.name : '"Pasted text"'})`}
                  value={extractSource}
                  onChange={(e) => setExtractSource(e.target.value)}
                />

                <select style={{ ...s.input, width: '100%', boxSizing: 'border-box' as const, marginBottom: '14px' }} value={extractListId} onChange={(e) => setExtractListId(e.target.value)}>
                  <option value="">No list</option>
                  {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>

                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    style={{ ...s.btn, flex: 1, opacity: extracting || (!extractFile && !extractText.trim()) ? 0.6 : 1, cursor: extracting || (!extractFile && !extractText.trim()) ? 'not-allowed' : 'pointer' }}
                    onClick={handleExtractSubmit}
                    disabled={extracting || (!extractFile && !extractText.trim())}
                  >
                    {extracting ? 'Extracting…' : 'Extract indicators'}
                  </button>
                  <button type="button" style={{ ...s.outlineBtn, flex: 1 }} onClick={closeExtract}>Cancel</button>
                </div>
              </>
            ) : (
              <>
                <div style={{ fontSize: '13px', color: '#e6edf3', marginBottom: extractResult.email ? '6px' : '14px' }}>
                  Found <strong>{extractResult.found}</strong> indicator{extractResult.found === 1 ? '' : 's'} in <strong>{extractResult.source}</strong>
                  {extractResult.found > 0 && (
                    <> — <span style={{ color: '#3fb950' }}>{extractResult.created} new</span>, <span style={{ color: '#d29922' }}>{extractResult.already_existed} already in your library</span></>
                  )}
                </div>
                {extractResult.email && (
                  <div style={{ fontSize: '12px', color: '#8b949e', marginBottom: '14px' }}>
                    From: <strong>{extractResult.email.from ?? 'unknown'}</strong>
                    {extractResult.email.subject && <> — "{extractResult.email.subject}"</>}
                    {' '}— {extractResult.email.attachmentCount} attachment{extractResult.email.attachmentCount === 1 ? '' : 's'}
                  </div>
                )}

                {extractResult.results.length > 0 && (
                  <div style={{ maxHeight: '320px', overflowY: 'auto', border: '1px solid #21262d', borderRadius: '6px', marginBottom: '14px' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse' as const, fontSize: '12px' }}>
                      <thead>
                        <tr style={{ borderBottom: '1px solid #30363d', color: '#8b949e', textAlign: 'left' as const }}>
                          <th style={{ padding: '6px 8px' }}>Type</th>
                          <th style={{ padding: '6px 8px' }}>Value</th>
                          <th style={{ padding: '6px 8px' }}>Verdict</th>
                          <th style={{ padding: '6px 8px' }}></th>
                        </tr>
                      </thead>
                      <tbody>
                        {extractResult.results.map((r, i) => {
                          const verdictDisplay = VERDICT_DISPLAY[r.verdict] ?? VERDICT_DISPLAY.unreviewed;
                          return (
                            <tr key={i} style={{ borderBottom: '1px solid #21262d' }}>
                              <td style={{ padding: '6px 8px' }}>
                                <span style={{ background: `${ENTITY_TYPE_COLORS[r.type]}22`, color: ENTITY_TYPE_COLORS[r.type], border: `1px solid ${ENTITY_TYPE_COLORS[r.type]}44`, borderRadius: '4px', padding: '2px 6px', fontSize: '10px', fontWeight: 700 }}>
                                  {ENTITY_TYPE_ICONS[r.type] ?? '•'} {ENTITY_TYPE_LABELS[r.type] ?? r.type.toUpperCase()}
                                </span>
                              </td>
                              <td style={{ padding: '6px 8px', fontFamily: 'monospace', color: '#e6edf3' }}>{r.value}</td>
                              <td style={{ padding: '6px 8px' }}>
                                <span style={{ background: `${verdictDisplay.color}22`, color: verdictDisplay.color, border: `1px solid ${verdictDisplay.color}44`, borderRadius: '20px', padding: '2px 10px', fontSize: '10px', fontWeight: 700 }}>{verdictDisplay.label}</span>
                              </td>
                              <td style={{ padding: '6px 8px' }}>
                                {!r.wasNew && <span style={{ background: '#d2992222', color: '#d29922', border: '1px solid #d2992244', borderRadius: '4px', padding: '2px 6px', fontSize: '10px', fontWeight: 700 }}>DUPLICATE</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                {extractResult.found === 0 && (
                  <div style={{ color: '#8b949e', fontSize: '13px', marginBottom: '14px' }}>No indicators were found in that input.</div>
                )}

                <div style={{ display: 'flex', gap: '8px' }}>
                  <button type="button" style={{ ...s.btn, flex: 1 }} onClick={closeExtract}>Done</button>
                  <button type="button" style={{ ...s.outlineBtn, flex: 1 }} onClick={() => { setExtractResult(null); setExtractFile(null); setExtractText(''); setExtractSource(''); }}>Extract more</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
