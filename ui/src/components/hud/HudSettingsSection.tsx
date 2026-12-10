import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import type { HudConfig } from '../../api/client';
import type { DatabaseInfo } from '../../api/types';
import type { PopupSummaryDto } from '../../api/types';
import { useI18n } from '../../i18n';

/** Delay before a font-size change is saved (the slider fires on every step while dragged). */
const SCALE_SAVE_DELAY_MS = 400;

/** Settings card for the live Winamax table HUD (overlay over table windows in the desktop app). */
export function HudSettingsSection({
  onNotify,
}: {
  onNotify: (tone: 'info' | 'good' | 'bad', msg: string) => void;
}) {
  const { tr } = useI18n();
  const [cfg, setCfg] = useState<HudConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [popups, setPopups] = useState<PopupSummaryDto[]>([]);
  const [dbs, setDbs] = useState<DatabaseInfo[]>([]);
  const [saving, setSaving] = useState(false);
  // Latest config for delayed saves (the font-size slider saves after the drag settles).
  const cfgRef = useRef<HudConfig | null>(null);
  cfgRef.current = cfg;
  const scaleTimer = useRef<number | undefined>(undefined);
  const aliveRef = useRef(true);

  const loadConfig = useCallback(() => {
    setLoadError(null);
    api
      .hudConfig()
      .then((c) => {
        if (aliveRef.current) setCfg(c);
      })
      .catch((err: unknown) => {
        if (aliveRef.current) setLoadError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    loadConfig();
    api
      .listPopups()
      .then((r) => aliveRef.current && setPopups(r.popups))
      .catch(() => undefined);
    api
      .listDatabases()
      .then((r) => aliveRef.current && setDbs(r.databases))
      .catch(() => undefined);
    return () => {
      aliveRef.current = false;
    };
  }, [loadConfig]);

  const save = async (patch: Partial<HudConfig>) => {
    const cur = cfgRef.current;
    if (!cur) return;
    const next = { ...cur, ...patch };
    cfgRef.current = next;
    setCfg(next);
    setSaving(true);
    try {
      const saved = await api.saveHudConfig(next);
      if (aliveRef.current) setCfg(saved);
    } catch (err) {
      onNotify('bad', err instanceof Error ? err.message : tr('Не удалось сохранить HUD', 'Failed to save HUD'));
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  /** Saves a pending font-size change now (slider released, focus left, key released). */
  const flushScale = () => {
    if (scaleTimer.current === undefined) return;
    window.clearTimeout(scaleTimer.current);
    scaleTimer.current = undefined;
    void save({});
  };

  const changeScale = (v: number) => {
    const cur = cfgRef.current;
    if (!cur) return;
    const next = { ...cur, scale: v };
    cfgRef.current = next;
    setCfg(next);
    window.clearTimeout(scaleTimer.current);
    scaleTimer.current = window.setTimeout(() => {
      scaleTimer.current = undefined;
      void save({});
    }, SCALE_SAVE_DELAY_MS);
  };

  if (!cfg) {
    if (!loadError) return null;
    return (
      <section className="sb-street-card hud-set">
        <b className="hud-set-title">{tr('HUD на столах (Winamax)', 'Table HUD (Winamax)')}</b>
        <div className="hud-set-check">
          <span className="hud-set-error">
            {tr('Не удалось загрузить настройки HUD', 'Failed to load HUD settings')}: {loadError}
          </span>
          <button type="button" className="pd-btn sm" onClick={loadConfig}>
            {tr('Повторить', 'Retry')}
          </button>
        </div>
      </section>
    );
  }
  return (
    <section className="sb-street-card hud-set">
      <b className="hud-set-title">{tr('HUD на столах (Winamax)', 'Table HUD (Winamax)')}</b>
      <label className="hud-set-check">
        <input
          type="checkbox"
          checked={cfg.enabled}
          disabled={saving}
          onChange={(e) => void save({ enabled: e.target.checked })}
        />
        {tr('Показывать HUD поверх открытых столов', 'Show HUD over open tables')}
      </label>
      <label className="hud-set-field">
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
        <span className="hud-set-note">
          {tr(
            'Закреплённая база: HUD, карточка игрока, динамика и попап по клику берут статы из неё, даже если в основном окне открыта другая база (например, руки кандидата).',
            'Pinned database: the HUD, player card, dynamic HUD and click popup read it even while another database (e.g. a candidate’s hands) is open in the main window.'
          )}
        </span>
      </label>
      <div className="hud-set-note">
        {tr(
          'Рассадка берётся из файла рук стола, статы — из базы HUD (выше). Для свежих статов включите автоимпорт папки Winamax. На инкогнито-столах показываются статы только текущей посадки. Встроенный HUD Winamax рисует статы в том же месте — его можно отключить в настройках клиента.',
          'Seating comes from the table hand-history file, stats from the HUD database (above). Enable auto-import of the Winamax folder for fresh stats. Incognito tables show stats of the current session only. Winamax built-in HUD draws in the same spot; you can turn it off in the client.'
        )}
      </div>
      <label className="hud-set-field">
        {tr('Попап по клику на панель', 'Popup opened on panel click')}
        <select
          value={cfg.popup_id ?? ''}
          disabled={saving}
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
      <label className="hud-set-check">
        <input
          type="checkbox"
          checked={cfg.dynamic_enabled}
          disabled={saving}
          onChange={(e) => void save({ dynamic_enabled: e.target.checked })}
        />
        {tr('Динамический HUD (по ходу раздачи)', 'Dynamic HUD (follows the hand)')}
      </label>
      <label className="hud-set-field">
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
        <span className="hud-set-note">
          {tr(
            'Импортированный HUD из Hand2Note 3 (например, GT adaptive dynamic HUD): под панелью игрока показываются только таблицы, подходящие к текущей раздаче — позиции, кто открыл, улица. Ход раздачи читается из лога клиента Winamax в реальном времени.',
            'An imported Hand2Note 3 HUD (e.g. GT adaptive dynamic HUD): only the tables matching the current hand (positions, who opened, street) are shown under each player. The hand is read live from the Winamax client log.'
          )}
        </span>
      </label>
      <label className="hud-set-check">
        {tr('Динамика только при выборке от', 'Dynamic HUD only with at least')}
        <input
          type="number"
          min={0}
          step={500}
          className="hud-set-num"
          defaultValue={cfg.dynamic_min_hands ?? 10000}
          key={`minh-${cfg.dynamic_min_hands}`}
          disabled={saving}
          onBlur={(e) => {
            const v = Math.max(0, Math.round(Number(e.target.value) || 0));
            if (v !== cfg.dynamic_min_hands) void save({ dynamic_min_hands: v });
          }}
        />
        {tr('рук на игрока', 'hands on the player')}
      </label>
      <label className="hud-set-check">
        <input
          type="checkbox"
          checked={cfg.dynamic_hide_folded ?? true}
          disabled={saving}
          onChange={(e) => void save({ dynamic_hide_folded: e.target.checked })}
        />
        {tr('Скрывать динамику у сфолдивших игроков и целиком, когда сфолдил герой', 'Hide the dynamic HUD of folded players, and all of it once the hero folds')}
      </label>
      <label className="hud-set-field">
        {tr('Размер шрифта', 'Font size')}: {cfg.scale.toFixed(2)}
        <input
          type="range"
          min={0.6}
          max={2}
          step={0.05}
          value={cfg.scale}
          onChange={(e) => changeScale(Number(e.target.value))}
          onPointerUp={flushScale}
          onKeyUp={flushScale}
          onBlur={flushScale}
        />
      </label>
    </section>
  );
}
