import { useState, useRef } from 'react';
import { apiClient } from '../api/client';
import { addToast } from './ToastContainer';

interface Props {
  incidentId: string;
  onImported: () => void;
}

interface ExtractResultItem {
  type: string;
  value: string;
  tags: string[];
  wasNew: boolean;
  entityId: string;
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

const s: Record<string, React.CSSProperties> = {
  overlay: {
    position: 'fixed', inset: 0, background: 'rgba(1,4,9,0.75)', backdropFilter: 'blur(2px)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
  },
  modal: {
    background: '#161b22', border: '1px solid #30363d', borderRadius: '10px',
    width: '720px', maxWidth: '92vw', maxHeight: '85vh', display: 'flex', flexDirection: 'column',
    boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
  },
  header: {
    padding: '16px 20px', borderBottom: '1px solid #30363d',
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  },
  title: { fontSize: '15px', fontWeight: 700, color: '#e6edf3' },
  body: { padding: '20px', overflowY: 'auto', flex: 1 },
  footer: { padding: '14px 20px', borderTop: '1px solid #30363d', display: 'flex', justifyContent: 'flex-end', gap: '10px' },
  closeBtn: { background: 'transparent', border: 'none', color: '#8b949e', fontSize: '18px', cursor: 'pointer', lineHeight: 1 },
  textarea: {
    width: '100%', minHeight: '140px', background: '#0d1117', border: '1px solid #30363d',
    borderRadius: '6px', padding: '10px 12px', color: '#e6edf3', fontSize: '13px', fontFamily: 'monospace',
    resize: 'vertical' as const, outline: 'none', boxSizing: 'border-box' as const, marginBottom: '10px',
  },
  input: { background: '#0d1117', border: '1px solid #30363d', borderRadius: '6px', padding: '8px 12px', color: '#e6edf3', fontSize: '13px', outline: 'none' },
  hint: { color: '#8b949e', fontSize: '12px', marginTop: '8px', lineHeight: 1.6 },
  btnPrimary: { background: '#238636', border: 'none', borderRadius: '6px', padding: '8px 18px', color: '#fff', fontSize: '13px', fontWeight: 600, cursor: 'pointer' },
  btnSecondary: { background: 'transparent', border: '1px solid #30363d', borderRadius: '6px', padding: '8px 18px', color: '#8b949e', fontSize: '13px', cursor: 'pointer' },
  table: { width: '100%', borderCollapse: 'collapse' as const, fontSize: '12px' },
  th: { textAlign: 'left' as const, color: '#8b949e', fontWeight: 600, padding: '6px 8px', borderBottom: '1px solid #30363d', textTransform: 'uppercase' as const, fontSize: '10px' },
  td: { padding: '6px 8px', borderBottom: '1px solid #21262d', color: '#e6edf3', fontFamily: 'monospace' },
  fileBtn: { background: '#21262d', border: '1px solid #30363d', borderRadius: '6px', padding: '7px 14px', color: '#c9d1d9', fontSize: '12px', cursor: 'pointer' },
  dropzone: {
    border: '1px dashed #30363d', borderRadius: '8px', padding: '16px', textAlign: 'center' as const,
    cursor: 'pointer', marginBottom: '10px', fontSize: '12px', color: '#8b949e',
  },
};

export default function BulkEntityImport({ incidentId, onImported }: Props) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [source, setSource] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ExtractResponse | null>(null);
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  function reset() {
    setFile(null);
    setText('');
    setSource('');
    setResult(null);
    setError('');
  }

  function close() {
    setOpen(false);
    reset();
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (f) setFile(f);
    e.target.value = '';
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) setFile(f);
  }

  async function handleImport() {
    if (!file && !text.trim()) return;
    setImporting(true);
    setError('');
    try {
      const formData = new FormData();
      if (file) formData.append('file', file);
      else formData.append('text', text);
      if (source.trim()) formData.append('source', source.trim());

      const res = await apiClient.post<ExtractResponse>(`/incidents/${incidentId}/entities/extract`, formData, {
        headers: { 'Content-Type': undefined },
      });
      setResult(res.data);
      onImported();
      if (res.data.found > 0) {
        addToast({
          id: Date.now().toString(),
          type: 'info',
          title: 'Import Complete',
          body: `${res.data.created} new entit${res.data.created === 1 ? 'y' : 'ies'}, ${res.data.already_existed} already in this incident.`,
          read: false,
          created_at: new Date().toISOString(),
        });
      }
    } catch (err: unknown) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setError((err as any)?.response?.data?.error ?? 'Import failed');
    } finally {
      setImporting(false);
    }
  }

  if (!open) {
    return (
      <button type="button" style={s.fileBtn} onClick={() => setOpen(true)}>
        ⇪ Import IOCs
      </button>
    );
  }

  return (
    <div style={s.overlay} onClick={close}>
      <div style={s.modal} onClick={(e) => e.stopPropagation()}>
        <div style={s.header}>
          <span style={s.title}>Import IOCs as Entities</span>
          <button type="button" style={s.closeBtn} onClick={close}>✕</button>
        </div>
        <div style={s.body}>
          {!result ? (
            <>
              <div
                style={{ ...s.dropzone, borderColor: dragOver ? '#58a6ff' : '#30363d', background: dragOver ? '#58a6ff11' : 'transparent' }}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.csv,.log,.eml,.msg,.pdf,.docx"
                  onChange={handleFileSelect}
                  style={{ display: 'none' }}
                />
                {file ? <>📄 {file.name} <span style={{ color: '#58a6ff' }}>(click to change)</span></> : 'Drop a report, CSV, email (.eml/.msg) or document here, or click to browse'}
              </div>

              <textarea
                style={{ ...s.textarea, opacity: file ? 0.5 : 1 }}
                value={text}
                disabled={!!file}
                onChange={(e) => setText(e.target.value)}
                placeholder={'Or paste text here — IPs, domains, URLs, emails and file hashes are pulled out automatically, including defanged notation like hxxp:// or evil[.]com'}
              />

              <input
                style={{ ...s.input, width: '100%', boxSizing: 'border-box' as const }}
                value={source}
                onChange={(e) => setSource(e.target.value)}
                placeholder={`Source (defaults to ${file ? file.name : '"Pasted text"'})`}
              />

              <div style={s.hint}>
                A dropped .eml or Outlook .msg is parsed as a real email (sender, body, attachment hashes). Anything already an entity on this incident is reported as a duplicate, not re-added — and every new entity still runs through enrichment and joins the cross-incident Indicator Library automatically, same as adding one by hand.
              </div>

              {error && <div style={{ color: '#f85149', fontSize: '12px', marginTop: '10px' }}>{error}</div>}
            </>
          ) : (
            <div>
              <div style={{ fontSize: '13px', color: '#e6edf3', marginBottom: result.email ? '6px' : '14px' }}>
                Found <strong>{result.found}</strong> indicator{result.found === 1 ? '' : 's'} in <strong>{result.source}</strong>
                {result.found > 0 && (
                  <> — <span style={{ color: '#3fb950' }}>{result.created} new</span>, <span style={{ color: '#d29922' }}>{result.already_existed} already in this incident</span></>
                )}
              </div>
              {result.email && (
                <div style={{ fontSize: '12px', color: '#8b949e', marginBottom: '14px' }}>
                  From: <strong>{result.email.from ?? 'unknown'}</strong>
                  {result.email.subject && <> — "{result.email.subject}"</>}
                  {' '}— {result.email.attachmentCount} attachment{result.email.attachmentCount === 1 ? '' : 's'}
                </div>
              )}
              {result.results.length > 0 && (
                <div style={{ maxHeight: '320px', overflowY: 'auto', border: '1px solid #21262d', borderRadius: '6px' }}>
                  <table style={s.table}>
                    <thead>
                      <tr>
                        <th style={s.th}>Type</th>
                        <th style={s.th}>Value</th>
                        <th style={s.th}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.results.map((r, i) => (
                        <tr key={i}>
                          <td style={s.td}>{r.type}</td>
                          <td style={s.td}>{r.value}</td>
                          <td style={s.td}>
                            {r.wasNew
                              ? <span style={{ color: '#3fb950' }}>✓ new</span>
                              : <span style={{ color: '#8b949e' }}>already in incident</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
        <div style={s.footer}>
          {result ? (
            <button type="button" style={s.btnPrimary} onClick={close}>Done</button>
          ) : (
            <>
              <button type="button" style={s.btnSecondary} onClick={close}>Cancel</button>
              <button
                type="button"
                style={{ ...s.btnPrimary, opacity: importing || (!file && !text.trim()) ? 0.6 : 1, cursor: importing || (!file && !text.trim()) ? 'not-allowed' : 'pointer' }}
                onClick={handleImport}
                disabled={importing || (!file && !text.trim())}
              >
                {importing ? 'Importing…' : 'Extract & Import'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
