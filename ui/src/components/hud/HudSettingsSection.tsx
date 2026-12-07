import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import type { HudConfig } from '../../api/client';
import type { DatabaseInfo } from '../../api/types';
import type { PopupSummaryDto } from '../../api/types';
import { useI18n } from '../../i18n';

/** Settings card for the live Winamax table HUD (overlay over table windows in the desktop app). */
export function HudSettingsSection({
  onNotify,
}: {
  onNotify: (tone: 'info' | 'good' | 'bad', msg: string) => void;
}) {
  const { tr } = useI18n();
  const [cfg, setCfg] = useState<HudConfig | null>(null);
  const [popups, setPopups] = useState<PopupSummaryDto[]>([]);
  const [dbs, setDbs] = useState<DatabaseInfo[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .hudConfig()
      .then((c) => alive && setCfg(c))
      .catch(() => undefined);
    api
      .listPopups()
      .then((r) => alive && setPopups(r.popups))
      .catch(() => undefined);
    api
      .listDatabases()
      .then((r) => alive && setDbs(r.databases))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const save = async (patch: Partial<HudConfig>) => {
    if (!cfg) return;
    const next = { ...cfg, ...patch };
    setCfg(next);
    setSaving(true);
    try {
      setCfg(await api.saveHudConfig(next));
    } catch (err) {
      onNotify('bad', err instanceof Error ? err.message : tr('Не удалось сохранить HUD', 'Failed to save HUD'));
    } finally {
      setSaving(false);
    }
  };

  if (!cfg) return null;
  return (
    <section className="sb-street-card" style={{ gap: 10 }}>
      <b style={{ fontSize: 13.5 }}>{tr('HUD на столах (Winamax)', 'Table HUD (Winamax)')}</b>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          type="checkbox"
          checked={cfg.enabled}
          disabled={saving}
          onChange={(e) => void save({ enabled: e.target.checked })}
        />
        {tr('Показывать HUD поверх открытых столов', 'Show HUD over open tables')}
      </label>
      <label style={{ display: 'grid', gap: 4 }}>
        {tr('База для HUD', 'HUD database')}
        <select
          value={cfg.db_path ?? ''}
          disabled={saving}
          onChange={(e) => void save({ db_path: e.target.value || null })}
        >
          <option value="">{tr('Активная база основного окна', 'Active database of the main window')}</option>
          {cfg.db_path && !dbs.some((d) => d.path === cfg.db_path) ? (
            <option value={cfg.db_path}>{cfg.db_path}</option>
          ) : null}
          {dbs.map((d) => (
            <option key={d.path} value={d.path}>
              {d.name} — {d.total_hands.toLocaleString()} {tr('рук', 'hands')}
            </option>
          ))}
        </select>
        <span style={{ fontSize: 12, opacity: 0.75 }}>
          {tr(
            'Закреплённая база: HUD, карточка игрока, динамика и попап по клику берут статы из неё, даже если в основном окне открыта другая база (например, руки кандидата).',
            'Pinned database: the HUD, player card, dynamic HUD and click popup read it even while another database (e.g. a candidate’s hands) is open in the main window.'
          )}
        </span>
      </label>
      <div style={{ fontSize: 12, opacity: 0.75 }}>
        {tr(
          'Рассадка берётся из файла рук стола, статы — из базы HUD (ниже). Для свежих статов включите автоимпорт папки Winamax. На инкогнито-столах статы недоступны. Встроенный HUD Winamax рисует статы в том же месте — его можно отключить в настройках клиента.',
          'Seating comes from the table hand-history file, stats from the HUD database (below). Enable auto-import of the Winamax folder for fresh stats. Incognito tables have no stats. Winamax built-in HUD draws in the same spot; you can turn it off in the client.'
        )}
      </div>
      <label style={{ display: 'grid', gap: 4 }}>
        {tr('Попап по клику на панель', 'Popup opened on panel click')}
        <select
          value={cfg.popup_id ?? ''}
          onChange={(e) => void save({ popup_id: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="">{tr('Первый попап в списке', 'First popup in the list')}</option>
          {popups.map((p) => (
            <option key={p.popup_id} value={p.popup_id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          type="checkbox"
          checked={cfg.dynamic_enabled}
          disabled={saving}
          onChange={(e) => void save({ dynamic_enabled: e.target.checked })}
        />
        {tr('Динамический HUD (по ходу раздачи)', 'Dynamic HUD (follows the hand)')}
      </label>
      <label style={{ display: 'grid', gap: 4 }}>
        {tr('Профиль динамического HUD', 'Dynamic HUD profile')}
        <select
          value={cfg.dynamic_popup_id ?? ''}
          disabled={saving}
          onChange={(e) => void save({ dynamic_popup_id: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="">{tr('Не выбран', 'None')}</option>
          {popups
            .filter((p) => p.is_hud)
            .map((p) => (
              <option key={p.popup_id} value={p.popup_id}>
                {p.name}
              </option>
            ))}
        </select>
        <span style={{ fontSize: 12, opacity: 0.75 }}>
          {tr(
            'Импортированный HUD из Hand2Note 3 (например, GT adaptive dynamic HUD): под панелью игрока показываются только таблицы, подходящие к текущей раздаче — позиции, кто открыл, улица. Ход раздачи читается из лога клиента Winamax в реальном времени.',
            'An imported Hand2Note 3 HUD (e.g. GT adaptive dynamic HUD): only the tables matching the current hand (positions, who opened, street) are shown under each player. The hand is read live from the Winamax client log.'
          )}
        </span>
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {tr('Динамика только при выборке от', 'Dynamic HUD only with at least')}
        <input
          type="number"
          min={0}
          step={500}
          style={{ width: 90 }}
          defaultValue={cfg.dynamic_min_hands ?? 5000}
          key={`minh-${cfg.dynamic_min_hands}`}
          disabled={saving}
          onBlur={(e) => {
            const v = Math.max(0, Math.round(Number(e.target.value) || 0));
            if (v !== cfg.dynamic_min_hands) void save({ dynamic_min_hands: v });
          }}
        />
        {tr('рук на игрока', 'hands on the player')}
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          type="checkbox"
          checked={cfg.dynamic_hide_folded ?? true}
          disabled={saving}
          onChange={(e) => void save({ dynamic_hide_folded: e.target.checked })}
        />
        {tr('Скрывать динамику у сфолдивших игроков и целиком, когда сфолдил герой', 'Hide the dynamic HUD of folded players, and all of it once the hero folds')}
      </label>
      <label style={{ display: 'grid', gap: 4 }}>
        {tr('Размер шрифта', 'Font size')}: {cfg.scale.toFixed(2)}
        <input
          type="range"
          min={0.6}
          max={2}
          step={0.05}
          value={cfg.scale}
          onChange={(e) => setCfg({ ...cfg, scale: Number(e.target.value) })}
          onMouseUp={() => void save({})}
          onKeyUp={() => void save({})}
        />
      </label>
      <label style={{ display: 'grid', gap: 4 }}>
        {tr('Непрозрачность фона', 'Background opacity')}: {Math.round(cfg.opacity * 100)}%
        <input
          type="range"
          min={0.3}
          max={1}
          step={0.02}
          value={cfg.opacity}
          onChange={(e) => setCfg({ ...cfg, opacity: Number(e.target.value) })}
          onMouseUp={() => void save({})}
          onKeyUp={() => void save({})}
        />
      </label>
    </section>
  );
}
