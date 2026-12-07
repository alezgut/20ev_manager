import React, { useEffect, useMemo, useState } from 'react';
import { Hammer, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../../api/client';
import type { AliasDto, DatabaseInfo, EtalonSummary } from '../../api/types';
import { useI18n } from '../../i18n';
import { Modal } from '../Modal';

interface EtalonBuilderModalProps {
  open: boolean;
  popups: Array<{ popup_id: number; name: string }>;
  defaultPopupId: number | null;
  onClose: () => void;
  /** Called after a profile was built, rebuilt or deleted. */
  onChanged: (built?: EtalonSummary) => void;
  onNotify: (tone: 'info' | 'good' | 'bad', msg: string) => void;
}

const fmtInt = (n: number) => n.toLocaleString('ru-RU');

/**
 * Reference ("etalon") profiles: evaluate one popup for a group of reference players (one alias
 * per player) on their own database and keep the per-cell corridor for comparing candidates.
 */
export const EtalonBuilderModal: React.FC<EtalonBuilderModalProps> = ({
  open,
  popups,
  defaultPopupId,
  onClose,
  onChanged,
  onNotify,
}) => {
  const { tr } = useI18n();
  const [profiles, setProfiles] = useState<EtalonSummary[]>([]);
  const [dbs, setDbs] = useState<DatabaseInfo[]>([]);
  const [aliases, setAliases] = useState<AliasDto[]>([]);
  const [name, setName] = useState('');
  const [popupId, setPopupId] = useState<number | null>(defaultPopupId);
  const [dbPath, setDbPath] = useState('');
  const [query, setQuery] = useState('TOP');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [replaceId, setReplaceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setPopupId(defaultPopupId);
    setReplaceId(null);
    setConfirmDelete(null);
    void Promise.all([
      api.etalonProfiles().catch(() => ({ profiles: [] as EtalonSummary[] })),
      api.listDatabases().catch(() => ({ active_path: null, databases: [] as DatabaseInfo[] })),
      api.listAliases().catch(() => ({ aliases: [] as AliasDto[] })),
    ]).then(([p, d, a]) => {
      setProfiles(p.profiles);
      setDbs(d.databases);
      setAliases(a.aliases);
      setDbPath((cur) => cur || d.active_path || d.databases[0]?.path || '');
    });
  }, [open, defaultPopupId]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return aliases.filter((a) => !q || a.name.toLowerCase().includes(q));
  }, [aliases, query]);

  const toggle = (id: number) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const loadForRebuild = async (p: EtalonSummary) => {
    try {
      const full = await api.etalonProfile(p.id);
      setName(full.name);
      setPopupId(full.popup_id);
      setDbPath(full.db_path);
      setSelected(new Set(full.member_list.map((m) => m.alias_id)));
      setQuery('');
      setReplaceId(full.id);
    } catch (err) {
      onNotify('bad', err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (id: string) => {
    if (confirmDelete !== id) {
      setConfirmDelete(id);
      return;
    }
    try {
      const r = await api.deleteEtalonProfile(id);
      setProfiles(r.profiles);
      setConfirmDelete(null);
      if (replaceId === id) setReplaceId(null);
      onChanged();
    } catch (err) {
      onNotify('bad', err instanceof Error ? err.message : String(err));
    }
  };

  const canBuild = !busy && name.trim().length > 0 && popupId != null && dbPath.length > 0 && selected.size > 0;

  const build = async () => {
    if (!canBuild || popupId == null) return;
    setBusy(true);
    try {
      const res = await api.buildEtalonProfile({
        name: name.trim(),
        popup_id: popupId,
        db_path: dbPath,
        alias_ids: aliases.filter((a) => selected.has(a.alias_id)).map((a) => a.alias_id),
        replace_id: replaceId,
      });
      onNotify(
        'good',
        tr(
          `Эталон «${res.name}» собран: ${res.members} игроков, ${fmtInt(res.total_hands)} рук`,
          `Reference "${res.name}" built: ${res.members} players, ${fmtInt(res.total_hands)} hands`
        )
      );
      const p = await api.etalonProfiles().catch(() => ({ profiles }));
      setProfiles(p.profiles);
      setReplaceId(res.id);
      onChanged(res);
    } catch (err) {
      onNotify('bad', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const popupName = (id: number) => popups.find((p) => p.popup_id === id)?.name ?? `#${id}`;
  const dbName = (path: string) => dbs.find((d) => d.path === path)?.name ?? path.split(/[\\/]/).pop() ?? path;

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      size="wide"
      title={tr('Эталоны', 'Reference profiles')}
      footer={
        <>
          <button type="button" className="pd-btn ghost" disabled={busy} onClick={onClose}>
            {tr('Закрыть', 'Close')}
          </button>
          <button type="button" className="pd-btn gold" disabled={!canBuild} onClick={() => void build()}>
            {replaceId ? <RefreshCw size={13} /> : <Hammer size={13} />}
            {busy
              ? tr(`Сборка… (${selected.size} игроков, около 1 с на игрока)`, `Building… (${selected.size} players, ~1 s each)`)
              : replaceId
                ? tr('Пересобрать', 'Rebuild')
                : tr('Собрать эталон', 'Build reference')}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13 }}>
        <div className="dim" style={{ fontSize: 12, lineHeight: 1.45 }}>
          {tr(
            'Эталон — снимок попапа по группе эталонных игроков (один алиас на игрока). По каждой ячейке считается коридор по игрокам: каждый игрок учитывается один раз, игроки с выборкой ниже минимума ячейки не учитываются. В окне попапа эталон включается в меню ⋯ → «Цели: эталон».',
            'A reference is a snapshot of a popup over a group of reference players (one alias per player). Each cell gets a corridor across players: every player counts once, players below the cell minimum sample are left out. Turn it on in the popup window: ⋯ → "Targets: reference".'
          )}
        </div>

        {profiles.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span className="faint" style={{ fontSize: 11, fontWeight: 650 }}>
              {tr('Собранные эталоны', 'Built references')}
            </span>
            {profiles.map((p) => (
              <div
                key={p.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '6px 10px',
                  borderRadius: 8,
                  background: replaceId === p.id ? 'var(--accent-bg)' : 'var(--panel-2)',
                  border: '1px solid var(--line)',
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 650 }}>{p.name}</div>
                  <div className="faint" style={{ fontSize: 11 }}>
                    {popupName(p.popup_id)} · {dbName(p.db_path)} · {p.members} {tr('игроков', 'players')} ·{' '}
                    {fmtInt(p.total_hands)} {tr('рук', 'hands')} · {new Date(p.created_at * 1000).toLocaleDateString()}
                  </div>
                </div>
                <button type="button" className="pd-btn sm ghost" disabled={busy} onClick={() => void loadForRebuild(p)}>
                  <RefreshCw size={12} />
                  {tr('Пересобрать…', 'Rebuild…')}
                </button>
                <button type="button" className="pd-btn sm ghost" disabled={busy} onClick={() => void remove(p.id)}>
                  <Trash2 size={12} />
                  {confirmDelete === p.id ? tr('Точно удалить?', 'Really delete?') : tr('Удалить', 'Delete')}
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <label style={{ display: 'grid', gap: 4 }}>
            <span className="faint" style={{ fontSize: 11 }}>{tr('Название', 'Name')}</span>
            <input
              className="pd-input"
              value={name}
              maxLength={80}
              placeholder={tr('например, MTT TOP 7+', 'e.g. MTT TOP 7+')}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label style={{ display: 'grid', gap: 4 }}>
            <span className="faint" style={{ fontSize: 11 }}>{tr('Попап', 'Popup')}</span>
            <select value={popupId ?? ''} onChange={(e) => setPopupId(e.target.value ? Number(e.target.value) : null)}>
              {popupId == null ? <option value="">—</option> : null}
              {popups.map((p) => (
                <option key={p.popup_id} value={p.popup_id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: 'grid', gap: 4 }}>
            <span className="faint" style={{ fontSize: 11 }}>{tr('База с руками эталона', 'Database with the reference hands')}</span>
            <select value={dbPath} onChange={(e) => setDbPath(e.target.value)}>
              {dbPath && !dbs.some((d) => d.path === dbPath) ? <option value={dbPath}>{dbPath}</option> : null}
              {dbs.map((d) => (
                <option key={d.path} value={d.path}>
                  {d.name} — {fmtInt(d.total_hands)} {tr('рук', 'hands')}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="faint" style={{ fontSize: 11, fontWeight: 650 }}>
              {tr(`Игроки эталона — алиасы (выбрано ${selected.size})`, `Reference players — aliases (${selected.size} selected)`)}
            </span>
            <span style={{ flex: 1 }} />
            <input
              className="pd-input sm"
              style={{ width: 180 }}
              value={query}
              placeholder={tr('Фильтр по имени', 'Filter by name')}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className="pd-btn sm ghost"
              onClick={() =>
                setSelected((cur) => {
                  const next = new Set(cur);
                  for (const a of shown) next.add(a.alias_id);
                  return next;
                })
              }
            >
              {tr(`Выбрать найденные (${shown.length})`, `Select shown (${shown.length})`)}
            </button>
            <button type="button" className="pd-btn sm ghost" onClick={() => setSelected(new Set())}>
              {tr('Снять все', 'Clear')}
            </button>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
              gap: 4,
              maxHeight: 260,
              overflowY: 'auto',
              padding: 8,
              borderRadius: 8,
              background: 'var(--panel-2)',
              border: '1px solid var(--line)',
            }}
          >
            {shown.length === 0 ? (
              <span className="faint" style={{ fontSize: 12 }}>
                {tr('Нет алиасов. Создайте их во вкладке «Базы» → алиасы.', 'No aliases. Create them in Databases → aliases.')}
              </span>
            ) : (
              shown.map((a) => (
                <label key={a.alias_id} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={selected.has(a.alias_id)} onChange={() => toggle(a.alias_id)} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={a.name}>
                    {a.name}
                  </span>
                  <span className="faint" style={{ fontSize: 11 }}>
                    {a.members.length}
                  </span>
                </label>
              ))
            )}
          </div>
          {replaceId ? (
            <div className="faint" style={{ fontSize: 11 }}>
              {tr(
                'Пересборка заменит выбранный эталон; попапы, где он включён, продолжат его показывать.',
                'Rebuilding replaces the selected reference; popups that use it keep showing it.'
              )}{' '}
              <button type="button" className="pd-btn sm ghost" onClick={() => setReplaceId(null)}>
                {tr('Собрать как новый', 'Build as new')}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </Modal>
  );
};
